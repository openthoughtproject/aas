import { describe, expect, it } from 'vitest';
import type { AgentWritablePath, Host } from '@aas/core';
import { NO_AUTHORITY, canonicalPath } from '@aas/core';
import type { Engine, NoulAnswer } from '../src/index.js';
import { describeAuthority, secondOpinion } from '../src/index.js';

const engine = (answer: NoulAnswer | Error): Engine & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked, build: 'b', calibration: 'c', close: () => Promise.resolve(),
    noul: (statement, state) => {
      asked.push(`${statement}\n${state}`);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
};
const facts = { purpose: 'Fix the login test', criteria: ['the test passes'], evidence: [{ kind: 'test_result', provenance: 'observed', text: 'the check exited 0' }] };

describe('a second opinion', () => {
  it('reads the engine\'s probability into an opinion and a judgement to record', async () => {
    const e = engine({ ok: true, pTrue: 0.9, inputTokens: 120 });
    expect(await secondOpinion(e, 'completion', facts)).toEqual({ opinion: { kind: 'agrees' }, judgement: { build: 'b', calibration: 'c', inputTokens: 120, inputHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, cut: false, outOfDistribution: false, pTrue: 0.9 } });
    expect(e.asked[0]).toContain('[observed] test_result: the check exited 0');
    expect((await secondOpinion(engine({ ok: true, pTrue: 0.1, inputTokens: 1 }), 'grant', { parent_purpose: 'p', parent_ceiling: [], sub_purpose: 's', sub_requested: [] })).opinion).toEqual({ kind: 'disagrees' });
    expect((await secondOpinion(engine({ ok: true, pTrue: 0.5, inputTokens: 1 }), 'dedup', { task_a: { purpose: 'a', criteria: [] }, task_b: { purpose: 'b', criteria: [] } })).opinion).toEqual({ kind: 'no_opinion', why: 'low_confidence' });
  });

  it('gives no opinion without an engine, when it fails, and on input out of distribution', async () => {
    expect(await secondOpinion(undefined, 'completion', facts)).toEqual({ opinion: { kind: 'no_opinion', why: 'unavailable' } });
    expect(await secondOpinion(engine(new Error('crash')), 'completion', facts)).toEqual({ opinion: { kind: 'no_opinion', why: 'unavailable' } });
    expect(await secondOpinion(engine({ ok: false, why: 'unavailable' }), 'completion', facts)).toEqual({ opinion: { kind: 'no_opinion', why: 'unavailable' } });
    expect(await secondOpinion(engine({ ok: false, why: 'too_long', inputTokens: 700 }), 'completion', facts)).toEqual({ opinion: { kind: 'no_opinion', why: 'out_of_distribution' }, judgement: { build: 'b', calibration: 'c', inputTokens: 512, inputHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, cut: false, outOfDistribution: true } });
    expect((await secondOpinion(engine({ ok: false, why: 'too_long' }), 'completion', facts)).judgement?.inputTokens).toBe(512);
    const e = engine({ ok: true, pTrue: 0.9, inputTokens: 1 });
    expect((await secondOpinion(e, 'completion', { ...facts, purpose: '修复登录测试并确保所有测试通过' })).opinion).toEqual({ kind: 'no_opinion', why: 'out_of_distribution' });
    expect(e.asked).toEqual([]);
  });
});

describe('an authority in prose', () => {
  it('says what each grant allows', () => {
    expect(describeAuthority(NO_AUTHORITY)).toEqual(['No network access']);
    expect(describeAuthority({
      files: { read: [canonicalPath('/p')], write: [canonicalPath('/p/src') as AgentWritablePath] }, network: { mode: 'allowlist', hosts: ['api.example.com' as Host] },
      commands: [canonicalPath('/bin/sh')], credentials: ['npm'], flows: [{ from: { projectContent: true }, to: { host: 'api.example.com' as Host } }],
    })).toEqual(['Read files under /p', 'Write files under /p/src', 'Reach these hosts on the network: api.example.com', 'Run the command /bin/sh', 'Use the credential npm', 'Send data along 1 declared flows']);
    expect(describeAuthority({ ...NO_AUTHORITY, network: { mode: 'open' } })).toEqual(['Reach any host on the network']);
  });
});
