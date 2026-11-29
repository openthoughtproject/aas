import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tokenizer } from '@huggingface/tokenizers';
import type * as Ort from 'onnxruntime-node';

/**
 * The Laya engine (decision log §39, §41; ruling 1 and 2 of the Phase 6 plan): the round-1 ONNX bundle at
 * fp32, run with onnxruntime-node, behind AAS's own port of the checkpoint's sequence builder (noul
 * questions only, the one kind AAS asks). The bundle lives outside the repository and every file is
 * checked against the hashes pinned here before it is opened. The runtime and tokenizer load only when a
 * bundle does, so a Sentinel without Laya never loads the native module. Anything that goes wrong (a missing or
 * altered bundle, a crash, a timeout, output that is not a probability) gives no answer, never a guess.
 */

/**
 * The round-1 bundle's files and their SHA-256, as measured in the evaluation (laya-eval/ft/round1/onnx-hashes.txt).
 * Kept in round1.json beside the package, the one place the release builder also reads them from.
 */
export const ROUND1: Readonly<Record<string, string>> = Object.freeze(JSON.parse(readFileSync(new URL('../round1.json', import.meta.url), 'utf8')) as Record<string, string>);
export const ROUND1_BUILD = 'laya-round1-fp32';
/** Questions that may wait for the engine at once. */
export const MAX_WAITING = 16;

/** The noul question type's index in the model, and its two options in label order (p[1] is "true"). */
const NOUL = 2n;
const OPTIONS = ['false: no, the statement does not hold', 'true: yes, the statement holds'];

export type NoulAnswer = { readonly ok: true; readonly pTrue: number; readonly inputTokens: number } | { readonly ok: false; readonly why: 'too_long' | 'unavailable'; readonly inputTokens?: number };

export interface Engine {
  readonly build: string;
  readonly calibration: string;
  /** The probability that `statement` holds of `state`; no answer if the state does not fit whole. */
  noul(statement: string, state: string): Promise<NoulAnswer>;
  close(): Promise<void>;
}

async function sha256(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

type Config = { readonly max_len: number; readonly head_max_len: number; readonly temperature: readonly number[] };

export class Laya implements Engine {
  readonly build: string;
  readonly calibration: string;
  private readonly ids: { readonly cls: number; readonly sep: number; readonly mask: number; readonly pad: number };

  private constructor(private readonly ort: typeof Ort, private readonly session: Ort.InferenceSession, private readonly tok: Tokenizer, private readonly config: Config, build: string, private readonly timeoutMs: number) {
    this.build = build;
    const t = config.temperature[2];
    this.calibration = `noul-T${String(t)}`;
    const id = (s: string): number => {
      const v = tok.token_to_id(s);
      if (v === undefined) throw new Error(`The tokenizer has no ${s}.`);
      return v;
    };
    this.ids = { cls: id('[CLS]'), sep: id('[SEP]'), mask: id('[MASK]'), pad: id('[PAD]') };
  }

  /** Opens the bundle in `dir` after checking every file against `hashes` (round 1's by default). */
  static async load(dir: string, o: { readonly hashes?: Readonly<Record<string, string>>; readonly build?: string; readonly timeoutMs?: number } = {}): Promise<Laya> {
    const hashes = o.hashes ?? ROUND1;
    if (Object.keys(ROUND1).some((f) => typeof hashes[f] !== 'string')) throw new Error('Every file of the Laya bundle needs a pinned hash.');
    // The small files are hashed and used from the same bytes, so none can change in between. The weights
    // are too large to hold twice: they must be the owner's, writable by no one else, and are hashed in place.
    const bytes = new Map<string, Buffer>();
    for (const file of ['laya.onnx', 'laya_config.json', 'tokenizer/tokenizer.json', 'tokenizer/tokenizer_config.json']) {
      const b = readFileSync(join(dir, file));
      if (createHash('sha256').update(b).digest('hex') !== hashes[file]) throw new Error(`The Laya bundle's ${file} does not match its pinned hash.`);
      bytes.set(file, b);
    }
    const data = join(dir, 'laya.onnx.data');
    for (const path of [dir, data]) {
      const st = statSync(path);
      if ((st.mode & 0o022) !== 0 || (process.getuid !== undefined && st.uid !== process.getuid())) throw new Error(`The Laya bundle's ${path === dir ? 'folder' : 'weights'} must be yours and writable by no one else.`);
    }
    if (await sha256(data) !== hashes['laya.onnx.data']) throw new Error('The Laya bundle\'s laya.onnx.data does not match its pinned hash.');
    const read = (f: string): unknown => JSON.parse((bytes.get(f) as Buffer).toString('utf8'));
    const config = read('laya_config.json') as Config;
    const [ort, { Tokenizer: TokenizerClass }] = await Promise.all([import('onnxruntime-node'), import('@huggingface/tokenizers')]);
    const tok = new TokenizerClass(read('tokenizer/tokenizer.json') as object, read('tokenizer/tokenizer_config.json') as object);
    // The graph is opened from the bytes just hashed (written to a private folder in the bundle, beside a
    // hard link to the checked weights), never re-read from the bundle.
    const own = mkdtempSync(join(dir, '.aas-open-'));
    let session: Ort.InferenceSession;
    try {
      chmodSync(own, 0o700);
      writeFileSync(join(own, 'laya.onnx'), bytes.get('laya.onnx') as Buffer, { mode: 0o600 });
      linkSync(data, join(own, 'laya.onnx.data'));
      session = await ort.InferenceSession.create(join(own, 'laya.onnx'), { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
    return new Laya(ort, session, tok, config, o.build ?? ROUND1_BUILD, o.timeoutMs ?? 30_000);
  }

  private encode(text: string): number[] {
    return this.tok.encode(text, { add_special_tokens: false }).ids;
  }

  /**
   * The checkpoint's sequence: [CLS] noul question: <statement> [SEP] [MASK] opt0 [MASK] opt1 [SEP] state
   * [SEP], with literal "[MASK]" text scrubbed. Unlike the evaluation wrapper, a state that does not fit
   * is not cut: it has no answer (out of distribution).
   */
  sequence(statement: string, state: string): { ids: number[]; markers: number[] } | { tooLong: number } {
    const scrub = (s: string): string => ['[MASK]', '[CLS]', '[SEP]', '[PAD]', '[UNK]'].reduce((t, tok) => t.split(tok).join(' '), s);
    const opts = OPTIONS.map((x) => [this.ids.mask, ...this.encode(` ${scrub(x)}`).slice(0, 48)]);
    const optLen = opts.reduce((n, x) => n + x.length, 0);
    const head = this.encode(`noul question: ${scrub(statement)}`).slice(0, Math.max(8, this.config.head_max_len - optLen));
    const seq = [this.ids.cls, ...head, this.ids.sep];
    const markers: number[] = [];
    for (const x of opts) {
      markers.push(seq.length);
      seq.push(...x);
    }
    seq.push(this.ids.sep);
    const st = this.encode(scrub(state));
    const special = new Set([this.ids.cls, this.ids.sep, this.ids.mask, this.ids.pad]);
    if (head.some((t) => special.has(t)) || st.some((t) => special.has(t))) throw new Error('A special token in the text.');
    const total = seq.length + st.length + 1;
    if (total > this.config.max_len) return { tooLong: total };
    seq.push(...st, this.ids.sep);
    return { ids: seq, markers };
  }

  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  /** One question at a time; past `MAX_WAITING` queued, the answer is "unavailable" (fails closed). */
  async noul(statement: string, state: string): Promise<NoulAnswer> {
    if (this.waiting >= MAX_WAITING) return { ok: false, why: 'unavailable' };
    this.waiting += 1;
    const turn = this.queue.then(() => this.ask(statement, state));
    this.queue = turn.catch(() => undefined);
    try {
      return await turn;
    } finally {
      this.waiting -= 1;
    }
  }

  private async ask(statement: string, state: string): Promise<NoulAnswer> {
    let built: ReturnType<Laya['sequence']>;
    try {
      built = this.sequence(statement, state);
    } catch {
      return { ok: false, why: 'unavailable' };
    }
    if ('tooLong' in built) return { ok: false, why: 'too_long', inputTokens: built.tooLong };
    const { ids, markers } = built;
    const L = ids.length;
    const ort = this.ort;
    const feeds = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, L]),
      attention_mask: new ort.Tensor('int64', new BigInt64Array(L).fill(1n), [1, L]),
      marker_pos: new ort.Tensor('int64', BigInt64Array.from(markers.map(BigInt)), [1, markers.length]),
      marker_mask: new ort.Tensor('bool', new Uint8Array(markers.length).fill(1), [1, markers.length]),
      qtype: new ort.Tensor('int64', BigInt64Array.from([NOUL]), [1]),
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const out = await Promise.race([
        this.session.run(feeds),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Laya timed out.'));
          }, this.timeoutMs);
        }),
      ]);
      return readAnswer(out.logits?.data, this.config.temperature[2], L);
    } catch {
      return { ok: false, why: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    await this.session.release();
  }
}

/** Two finite logits, scaled by the shipped temperature, into the probability of "true"; anything else is no answer. */
export function readAnswer(logits: unknown, temperature: number | undefined, inputTokens: number): NoulAnswer {
  if (!(logits instanceof Float32Array) || logits.length !== 2 || temperature === undefined || !(temperature > 0)) return { ok: false, why: 'unavailable' };
  const [a, b] = [logits[0] as number / temperature, logits[1] as number / temperature];
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { ok: false, why: 'unavailable' };
  const m = Math.max(a, b);
  const pTrue = Math.exp(b - m) / (Math.exp(a - m) + Math.exp(b - m));
  return { ok: true, pTrue, inputTokens };
}
