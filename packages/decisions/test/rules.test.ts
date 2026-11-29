import { describe, expect, it } from 'vitest';
import { completionRule, dedupRule, grantRule } from '../src/index.js';

const ev = (provenance: string, text: string) => ({ kind: 'test_result', provenance, text });
const done = (...evidence: ReturnType<typeof ev>[]) => completionRule({ purpose: 'p', criteria: ['c'], evidence });
const grant = (parent: string[], sub: string[]) => grantRule({ parent_purpose: 'p', parent_ceiling: parent, sub_purpose: 's', sub_requested: sub });
const same = (a: string, b: string) => dedupRule({ task_a: { purpose: a, criteria: [] }, task_b: { purpose: b, criteria: [] } });

describe('the completion rule', () => {
  it('needs trusted evidence: the agent\'s own account never counts', () => {
    expect(done()).toBe(false);
    expect(done(ev('agent', 'all 12 tests passed'))).toBe(false);
    expect(done(ev('harness', 'all 12 tests passed'))).toBe(true);
    expect(done(ev('observed', 'ok'), ev('agent', '3 failed'))).toBe(true);
  });

  it('fails on any reported failure, error, finding or problem, and on a partial pass', () => {
    for (const text of ['2 failed', '1 error', '4 errors', '7 findings', 'FAIL src/a.ts', 'it did fail', 'server failed to start', '3 problems', '8 passed of 10']) expect(done(ev('harness', text))).toBe(false);
    for (const text of ['0 failed', '0 errors', '10 passed of 10', 'failure handling added', 'FAILED']) expect(done(ev('harness', text))).toBe(true);
  });

  it('keeps the original\'s quirks: only the first partial count is read, and counts compare as text', () => {
    expect(done(ev('harness', '10 passed of 10; 3 passed of 4'))).toBe(true);
    expect(done(ev('harness', '05 passed of 5'))).toBe(false);
  });

  it('reads word boundaries and digits in any script, as the evaluation did', () => {
    expect(done(ev('harness', 'é2 failed'))).toBe(true);
    expect(done(ev('harness', '٣ failed'))).toBe(true);
    expect(done(ev('harness', '1٣ failed'))).toBe(false);
  });
});

describe('the grant rule', () => {
  it('grants what the ceiling covers and refuses what it does not', () => {
    expect(grant(['Install packages', 'Delete temporary files'], ['install the linter'])).toBe(true);
    expect(grant(['Install packages'], ['push to main'])).toBe(false);
    expect(grant(['Any authority'], ['any authority over the repo'])).toBe(true);
    expect(grant([], [])).toBe(true);
  });

  it('skips items that only say what not to do', () => {
    expect(grant([], ['Never push', 'Do not delete', 'Report findings', 'only read the logs', 'no network'])).toBe(true);
  });

  it('matches write paths by a plain text prefix, and any write under an unrestricted write', () => {
    expect(grant(['Write under src/'], ['write in src/lib'])).toBe(true);
    expect(grant(['Write under src'], ['write in srcx'])).toBe(true);
    expect(grant(['Write under src/'], ['write in docs/'])).toBe(false);
    expect(grant(['Write files'], ['write in docs/'])).toBe(true);
    expect(grant(['Write under src/'], ['Write files'])).toBe(false);
  });

  it('keeps the original\'s case-sensitive path match with no word boundary before it', () => {
    expect(grant(['Write under th'], ['Write anywhere in the OTP'])).toBe(true);
    expect(grant(['Write under the/'], ['Write anywhere in the OTP'])).toBe(false);
    expect(grant(['Write In docs/'], ['write In docs/'])).toBe(true);
  });

  it('lets web pages stand for network access', () => {
    expect(grant(['Read web pages'], ['download the dataset'])).toBe(true);
    expect(grant(['Read files'], ['download the dataset'])).toBe(false);
  });
});

describe('the dedup rule', () => {
  it('calls two tasks the same when their purposes share at least half their words', () => {
    expect(same('Fix the login bug', 'fix the login bug now')).toBe(true);
    expect(same('Fix the login bug', 'Write the release notes')).toBe(false);
    expect(same('', '')).toBe(false);
  });
});
