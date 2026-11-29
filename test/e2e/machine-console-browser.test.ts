import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import type { Json } from '@aas/core';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addRequest, decision, migrate, open } from '@aas/store';
import { Sentinel } from '@aas/sentinel';
import { MachineConsole } from '../../packages/service/src/console.js';
import { consoleProject } from '../../packages/service/src/console-data.js';
import { consolePage } from '../../packages/service/src/console-page.js';
import { seedSigned } from '../support/contracts.js';
import { ask } from '../support/e2e.js';

/**
 * The machine's console in a real browser (aas docs/console-plan.md): this machine's Chrome, driven by Playwright,
 * with a virtual passkey. What an agent wrote is shown as text, never run; the console works from the keyboard; and a
 * request is approved with the passkey, checked by its project. Runs where Chrome is installed; skipped elsewhere.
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

  it('shows what agents wrote as text, works from the keyboard, and approves with the passkey', { timeout: 90_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const custody = seedCustody(generateKeyPair().privateKey);
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const project = { id: 'novelist-id', name: 'novelist', autonomy: 'supervised', agent: { name: 'claude-code', model: 'claude-sonnet-5-5' } };
    const board = new MachineConsole({
      custody,
      page: consolePage,
      data: () => Promise.resolve({ machine: { node: 'host-test', isolation: 'basic', engine: null, agents: [], passkeys: 1 }, projects: [consoleProject(db, project)] } as unknown as Json),
      challenge: (_p, ids, d, shown) => s.consoleChallenge(ids, d, shown) as unknown as Json,
      decide: (_p, ids, body, origin) => ({ decided: s.consoleDecide(ids, body, origin) }),
    });
    await board.start();
    const page = await (await browser.newContext()).newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await withPasskey(page);
    // One authenticator for both pages: the same tab. The passkey is for localhost, so it serves every local page.
    await page.goto(((await ask(control, { id: 'r', op: 'register-link' })).data as { url: string }).url);
    await page.getByRole('button', { name: 'Register passkey' }).click();
    await expect.poll(async () => page.getByRole('status').textContent()).toContain('Registered');
    addRequest(db, { id: 'first', projectId: 'project', subject: { ask: 'start' }, view: 'Start work on the novel?\nUp to 2 hours and 5.00 USD.', requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    // An agent's text full of markup: shown as text, never run or turned into elements (ASVS V3.2.2).
    const markup = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script><b>bold</b>';
    addRequest(db, { id: 'markup', projectId: 'project', subject: { ask: 'call' }, view: markup, requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });

    await page.goto(board.link());
    await page.waitForSelector('.view');
    expect(await page.getAttribute('html', 'lang')).toBe('en');
    expect(await page.getByRole('heading', { level: 1 }).textContent()).toBe('2 decisions need you.');
    await expect.poll(() => page.title()).toBe('(2) AAS console');
    // The session went from the link's fragment into this tab, and out of the address.
    expect(new URL(page.url()).hash).toBe('#home');

    await page.evaluate("location.hash = '#waiting/novelist/markup'");
    await page.waitForSelector('.signed-body');
    const shown = await page.locator('.signed-body').textContent();
    expect(shown).toContain('<img src=x onerror="window.pwned=1">');
    expect(await page.evaluate("({ pwned: window.pwned ?? null, img: document.querySelectorAll('main img, main script').length, inside: document.querySelectorAll('.signed-body *:not(p)').length })")).toEqual({ pwned: null, img: 0, inside: 0 });

    // From the keyboard: go home with G then H, the shortcuts with ?, search and jump with Command K.
    await page.locator('.crumbs').click();
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect.poll(() => page.evaluate<string>('location.hash')).toBe('#home');
    await page.keyboard.press('Shift+Slash');
    await expect.poll(() => page.locator('dialog.help[open]').count()).toBe(1);
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('dialog.help[open]').count()).toBe(0);
    await page.keyboard.press('Meta+k');
    await expect.poll(() => page.locator('dialog.palette[open]').count()).toBe(1);
    await page.keyboard.type('start work novelist');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate<string>('location.hash')).toBe('#waiting/novelist/first');

    // Approve with A: one Touch ID (here a virtual one), checked by the project against the console's origin. A key
    // decides only the request in full view, never one chosen behind it.
    await page.getByRole('checkbox', { name: 'Choose Tool call in novelist' }).check();
    await page.locator('.crumbs').click();
    await page.keyboard.press('a');
    await expect.poll(async () => page.getByRole('status').textContent()).toContain('Approved 1 request.');
    expect(decision(db, 'first')?.decision).toBe('approve');
    expect(decision(db, 'markup')).toBeUndefined();
    await expect.poll(() => page.title()).toBe('(1) Waiting · AAS');

    // What was chosen is decided together only from the review, which shows each request in full.
    await page.getByRole('link', { name: 'Review 1' }).click();
    await expect.poll(() => page.evaluate<string>('location.hash')).toBe('#waiting/~chosen');
    expect(await page.locator('.batch-item .signed-body').textContent()).toContain('<img src=x');
    await page.getByRole('button', { name: 'Deny 1' }).click();
    await expect.poll(() => decision(db, 'markup')?.decision).toBe('deny');
    await expect.poll(() => page.title()).toBe('Waiting · AAS');

    // Nothing loads from elsewhere: no request leaves the page's own origin.
    const origin = new URL(page.url()).origin;
    const away: string[] = [];
    page.on('request', (r) => { if (!r.url().startsWith(origin)) away.push(r.url()); });
    await page.reload();
    await page.waitForSelector('.view');
    expect(away).toEqual([]);
    expect(errors).toEqual([]);
    await board.close();
    await s.close();
  });
});
