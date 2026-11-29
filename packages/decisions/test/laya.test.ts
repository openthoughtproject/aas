import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Laya, MAX_WAITING, ROUND1, readAnswer } from '../src/index.js';

/**
 * The adapter against a tiny synthetic model (test/fixtures/tiny): the round-1 graph's inputs and output,
 * with logits = 0.1 × marker position − 1, and a word-level tokenizer. The real bundle's parity is in
 * laya-private.test.ts.
 */
const tiny = join(import.meta.dirname, 'fixtures', 'tiny');
const files = ['laya.onnx', 'laya.onnx.data', 'laya_config.json', 'tokenizer/tokenizer.json', 'tokenizer/tokenizer_config.json'];
const hashesOf = (dir: string) => Object.fromEntries(files.map((f) => [f, createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')]));
const scratch = mkdtempSync(join(tmpdir(), 'aas-laya-'));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});
const softmaxTrue = (a: number, b: number) => Math.exp(b) / (Math.exp(a) + Math.exp(b));

describe('the Laya adapter', () => {
  it('pins the round-1 bundle\'s five files', () => {
    expect(Object.keys(ROUND1).sort()).toEqual([...files].sort());
  });

  it('opens a bundle only when every file matches its pinned hash', async () => {
    await expect(Laya.load(tiny)).rejects.toThrow('does not match its pinned hash');
    const altered = join(scratch, 'altered');
    cpSync(tiny, altered, { recursive: true });
    const hashes = hashesOf(tiny);
    writeFileSync(join(altered, 'laya_config.json'), '{"max_len":40,"head_max_len":24,"temperature":[1,1,9]}');
    await expect(Laya.load(altered, { hashes })).rejects.toThrow('laya_config.json does not match');
  });

  it('asks a noul question in the checkpoint\'s sequence and reads the calibrated probability of "true"', async () => {
    const laya = await Laya.load(tiny, { hashes: hashesOf(tiny), build: 'tiny' });
    expect(laya.build).toBe('tiny');
    expect(laya.calibration).toBe('noul-T2');
    const built = laya.sequence('the statement', 'a b c');
    expect(built).toMatchObject({ markers: [7, 17] });
    const a = await laya.noul('the statement', 'a b c [MASK] d');
    // [CLS] noul question : the statement [SEP] is 7 tokens, so the first marker sits at 7; the first
    // option is [MASK] and 9 words, so the second sits at 17; with the second (8) and [SEP] the head is 26
    // tokens, then the scrubbed state's 4 words and [SEP].
    expect(a).toMatchObject({ ok: true, inputTokens: 31 });
    expect(a.ok && a.pTrue).toBeCloseTo(softmaxTrue((0.7 - 1) / 2, (1.7 - 1) / 2), 6);
    await laya.close();
  });

  it('gives no answer, rather than a cut one, when the state does not fit whole', async () => {
    const laya = await Laya.load(tiny, { hashes: hashesOf(tiny) });
    expect(await laya.noul('the statement', 'a '.repeat(30))).toEqual({ ok: false, why: 'too_long', inputTokens: 57 });
    await laya.close();
  });

  it('fails closed on a crash, a timeout or a broken tokenizer', async () => {
    const laya = await Laya.load(tiny, { hashes: hashesOf(tiny), timeoutMs: 20 });
    const inner = laya as unknown as { session: { run: () => Promise<unknown> }; tok: { encode: () => never } };
    const run = inner.session.run.bind(inner.session);
    inner.session.run = () => Promise.reject(new Error('boom'));
    expect(await laya.noul('s', 'a')).toEqual({ ok: false, why: 'unavailable' });
    inner.session.run = () => new Promise(() => undefined);
    expect(await laya.noul('s', 'a')).toEqual({ ok: false, why: 'unavailable' });
    inner.session.run = run;
    inner.tok.encode = () => {
      throw new Error('bad text');
    };
    expect(await laya.noul('s', 'a')).toEqual({ ok: false, why: 'unavailable' });
    await laya.close();
  });

  it('refuses a tokenizer without the special tokens it needs', async () => {
    const broken = join(scratch, 'broken');
    cpSync(tiny, broken, { recursive: true });
    const tok = JSON.parse(readFileSync(join(broken, 'tokenizer', 'tokenizer.json'), 'utf8')) as { model: { vocab: Record<string, number> }; added_tokens: { content: string }[] };
    delete tok.model.vocab['[MASK]'];
    tok.added_tokens = tok.added_tokens.filter((t) => t.content !== '[MASK]');
    writeFileSync(join(broken, 'tokenizer', 'tokenizer.json'), JSON.stringify(tok));
    await expect(Laya.load(broken, { hashes: {} })).rejects.toThrow('needs a pinned hash');
    await expect(Laya.load(broken, { hashes: hashesOf(broken) })).rejects.toThrow('has no [MASK]');
  });

  it('refuses weights others can change, and text that would read as the model\'s own markers', async () => {
    const loose = join(scratch, 'loose');
    cpSync(tiny, loose, { recursive: true });
    const { chmodSync } = await import('node:fs');
    chmodSync(join(loose, 'laya.onnx.data'), 0o666);
    await expect(Laya.load(loose, { hashes: hashesOf(loose) })).rejects.toThrow('writable by no one else');
    const laya = await Laya.load(tiny, { hashes: hashesOf(tiny) });
    // Literal markers are scrubbed before encoding, so they never become the model's own tokens.
    const plain = await laya.noul('the statement', 'a b');
    expect(await laya.noul('the statement', 'a [CLS] b [SEP]')).toEqual(plain);
    const inner = laya as unknown as { tok: { encode: (t: string) => { ids: number[] } } };
    const encode = inner.tok.encode.bind(inner.tok);
    inner.tok.encode = (t: string) => (t.includes('a') ? { ids: [3] } : encode(t));
    expect(await laya.noul('the statement', 'a')).toEqual({ ok: false, why: 'unavailable' });
    await laya.close();
  });

  it('answers one question at a time, and refuses past the queue\'s limit', async () => {
    const laya = await Laya.load(tiny, { hashes: hashesOf(tiny) });
    const asks = Array.from({ length: MAX_WAITING + 4 }, () => laya.noul('the statement', 'a'));
    const answers = await Promise.all(asks);
    expect(answers.filter((a) => a.ok)).toHaveLength(MAX_WAITING);
    expect(answers.slice(MAX_WAITING).every((a) => !a.ok)).toBe(true);
    await laya.close();
  });

  it('reads only two finite logits under a positive temperature', () => {
    expect(readAnswer(new Float32Array([0, 0]), 1, 3)).toEqual({ ok: true, pTrue: 0.5, inputTokens: 3 });
    expect(readAnswer(new Float32Array([0, 0, 0]), 1, 3)).toEqual({ ok: false, why: 'unavailable' });
    expect(readAnswer([0, 0], 1, 3)).toEqual({ ok: false, why: 'unavailable' });
    expect(readAnswer(new Float32Array([0, Number.NaN]), 1, 3)).toEqual({ ok: false, why: 'unavailable' });
    expect(readAnswer(new Float32Array([0, 0]), undefined, 3)).toEqual({ ok: false, why: 'unavailable' });
    expect(readAnswer(new Float32Array([0, 0]), 0, 3)).toEqual({ ok: false, why: 'unavailable' });
  });
});
