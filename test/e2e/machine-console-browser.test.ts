import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import type { Json } from '@aas/core';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addRequest, audited, closeAttempt, decision, endGroup, migrate, open } from '@aas/store';
import { Sentinel } from '@aas/sentinel';
import { MachineConsole } from '../../packages/service/src/console.js';
import { consoleProject } from '../../packages/service/src/console-data.js';
import { seedSigned } from '../support/contracts.js';
import { ask } from '../support/e2e.js';

/**
 * The machine's console in a real browser (docs/console-design.md): the built app in packages/console, served by the
 * Sentinel, in this machine's Chrome driven by Playwright with a virtual passkey. What an agent wrote is shown as text,
 * never run; the console works from the keyboard; authority is approved with the passkey, checked by its project, and
 * routine work is answered without one; nothing loads from elsewhere and the content-security policy is never broken.
 * Runs where Chrome is installed; skipped elsewhere.
 */
const chrome = process.env.AAS_CHROME ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '');
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const T = timestamp('2026-11-28T09:00:00.000Z');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-machine-console-')));

describe.skipIf(!existsSync(chrome))('the machine console in a real browser', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chrome, headless: true });
  }, 60_000);
  afterAll(async () => {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function withPasskey(page: Page): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  }

  it('shows what agents wrote as text, works from the keyboard, approves with the passkey and answers without one', { timeout: 90_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const custody = seedCustody(generateKeyPair().privateKey);
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const project = { id: 'novelist-id', name: 'novelist', autonomy: 'supervised', agent: { name: 'claude-code', model: 'claude-sonnet-5-5' } };
    const acts: unknown[] = [];
    const board = new MachineConsole({
      custody,
      data: () => Promise.resolve({ machine: { node: 'host-test', isolation: 'basic', engine: null, agents: [{ name: 'claude-code', model: 'claude-sonnet-5-5' }], passkeys: 1 }, projects: [consoleProject(db, project)] } as unknown as Json),
      challenge: (_p, ids, d, shown) => s.consoleChallenge(ids, d, shown) as unknown as Json,
      decide: (_p, ids, body, origin) => ({ decided: s.consoleDecide(ids, body, origin) }),
      act: (p, op, args) => {
        acts.push([p, op, args]);
        return { ok: op };
      },
    });
    await board.start();
    const page = await (await browser.newContext()).newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // A content-security policy broken by anything (an inline style a library adds without the nonce) is a console error.
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await withPasskey(page);
    // One authenticator for both pages: the same tab. The passkey is for localhost, so it serves every local page.
    await page.goto(((await ask(control, { id: 'r', op: 'register-link' })).data as { url: string }).url);
    await page.getByRole('button', { name: 'Register passkey' }).click();
    await expect.poll(async () => page.getByRole('status').textContent()).toContain('Registered');
    addRequest(db, { id: 'first', projectId: 'project', subject: { ask: 'price', model: 'm' }, view: 'Approve the price of m?\nInput: $1.00 per million tokens\nOutput: $2.00 per million tokens', requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    // An agent's text full of markup: shown as text, never run or turned into elements (ASVS V3.2.2).
    const markup = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script><b>bold</b>';
    addRequest(db, { id: 'markup', projectId: 'project', subject: { ask: 'call' }, view: markup, requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    addRequest(db, { id: 'judge-g-done-0123456789abcdef0123456789abcdef', projectId: 'project', subject: { ask: 'judge', group: 'g', goal: 'done', work: 'w' }, view: 'Was this goal met?\nGoal: The story is written', requestedBy: { supervisor: 's1' }, requestedAt: T, preset: 'supervised' });

    await page.goto(board.link());
    await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
    expect(await page.getAttribute('html', 'lang')).toBe('en');
    await expect.poll(() => page.title()).toBe('(3) Overview · AAS');
    // The session went from the link's fragment into this tab, and out of the address.
    expect(new URL(page.url()).hash).toBe('#/');
    await expect.poll(() => page.getByText('Needs your decision').count()).toBe(1);

    // What an agent wrote stays text: the request's markup is the decision's title, with nothing made of it.
    await page.evaluate("location.hash = '#/inbox/novelist/markup'");
    await expect.poll(async () => page.getByRole('heading', { level: 1 }).textContent()).toBe(markup);
    expect(await page.evaluate("({ pwned: window.pwned ?? null, made: document.querySelectorAll('main img, main script, main b').length })")).toEqual({ pwned: null, made: 0 });

    // From the keyboard: G then H goes home; Command K searches and jumps.
    await page.evaluate('document.activeElement instanceof HTMLElement && document.activeElement.blur()');
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect.poll(() => page.evaluate<string>('location.hash')).toBe('#/');
    await page.keyboard.press('Meta+k');
    await page.getByPlaceholder('Search runs, projects, pages…').waitFor();
    await page.keyboard.type('price of m');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate<string>('location.hash')).toBe('#/inbox/novelist/first');

    // Authority with A: one Touch ID (here a virtual one), checked by the project against the console's origin. The key
    // decides only the request in full view.
    await page.getByRole('heading', { level: 1, name: 'Approve the price of m?' }).waitFor();
    await page.evaluate('document.activeElement instanceof HTMLElement && document.activeElement.blur()');
    await page.keyboard.press('a');
    await expect.poll(() => decision(db, 'first')?.decision).toBe('approve');
    expect(decision(db, 'markup')).toBeUndefined();
    await expect.poll(() => page.title()).toBe('(2) Decision · AAS');

    // The markup request, denied with its button, also with the passkey.
    await page.evaluate("location.hash = '#/inbox/novelist/markup'");
    await page.getByRole('button', { name: 'Deny' }).click();
    await expect.poll(() => decision(db, 'markup')?.decision).toBe('deny');

    // Routine work is the person's word: judging a goal answers through /answer, with no passkey asked.
    await page.evaluate("location.hash = '#/inbox/novelist/judge-g-done-0123456789abcdef0123456789abcdef'");
    await page.getByText('Your word is enough; no passkey').waitFor();
    await page.getByRole('button', { name: 'Goal met' }).click();
    await expect.poll(() => acts).toEqual([['novelist-id', 'answer', { request: 'judge-g-done-0123456789abcdef0123456789abcdef', decision: 'approve' }]]);

    // A dialog (the search) adds the one run-time style, under the page's nonce: the policy is not broken.
    await page.keyboard.press('Meta+k');
    await page.getByPlaceholder('Search runs, projects, pages…').waitFor();
    await page.keyboard.press('Escape');

    // Nothing loads from elsewhere: no request leaves the page's own origin.
    const origin = new URL(page.url()).origin;
    const away: string[] = [];
    page.on('request', (r) => { if (!r.url().startsWith(origin)) away.push(r.url()); });
    await page.reload();
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    expect(away).toEqual([]);
    expect(errors).toEqual([]);
    await board.close();
    await s.close();
  });

  it('says why a run failed when its agent never started', { timeout: 60_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const custody = seedCustody(generateKeyPair().privateKey);
    seedSigned(db, custody, { project: dir, now: T, attempts: ['a1'] });
    // As on a machine where the agent was never set up: the attempt closed at once, and the record says why.
    const why = 'The agent claude-code is not set up on this machine: connect it in the console’s setup (aas open), then start the work again.';
    audited(db, T, { event: 'attempt.not_started', attempt: 'a1', why }, () => undefined);
    closeAttempt(db, 'a1', 'failed_retryable', T);
    db.prepare("UPDATE tasks SET state = 'failed' WHERE id = 't-a1'").run();
    endGroup(db, 'g', 'failed', 'futility', T);
    const project = { id: 'novelist-id', name: 'novelist', autonomy: 'supervised', agent: { name: 'claude-code', model: 'claude-sonnet-5-5' } };
    const board = new MachineConsole({
      custody,
      data: () => Promise.resolve({ machine: { node: 'host-test', isolation: 'standard', engine: null, agents: [{ name: 'claude-code', model: 'claude-sonnet-5-5' }], passkeys: 1 }, projects: [consoleProject(db, project)] } as unknown as Json),
    });
    await board.start();
    const page = await (await browser.newContext()).newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(board.link());
    await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
    await page.evaluate("location.hash = '#/runs/novelist/g'");
    await page.getByText('Its plan could not be finished.').waitFor();
    expect(await page.getByText('Its agent never started:').locator('..').textContent()).toBe(`Its agent never started: ${why}`);
    expect(await page.getByText('Did not start:').locator('..').textContent()).toBe(`Did not start: ${why}`);
    // The last attempt of a failed task was not retried, and the page does not say it was.
    expect(await page.getByText('retried').count()).toBe(0);
    expect(errors).toEqual([]);
    await board.close();
  });
});
