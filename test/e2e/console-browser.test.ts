import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addRequest, decision, migrate, open } from '@aas/store';
import { Sentinel } from '@aas/sentinel';
import { seedSigned } from '../support/contracts.js';
import { ask } from '../support/e2e.js';

/**
 * The console in a real browser (Phase 8): this machine's Chrome, driven by Playwright, with a virtual
 * passkey. Runs where Chrome is installed (the development Mac); skipped elsewhere.
 */
// Only on macOS by default: the Linux VM sees the Mac's /Applications through its mount, but cannot run it.
const chrome = process.env.AAS_CHROME ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '');
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const T = timestamp('2026-11-18T09:00:00.000Z');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-browser-')));

describe.skipIf(!existsSync(chrome))('the console in a real browser', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--host-resolver-rules=MAP rebound.test 127.0.0.1'] });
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

  it('registers a passkey, then approves a request from the console with it, by keyboard', { timeout: 60_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const custody = seedCustody(generateKeyPair().privateKey);
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const context = await browser.newContext();
    const page = await context.newPage();
    await withPasskey(page);
    // One authenticator for both pages: the same tab.
    await page.goto(((await ask(control, { id: 'r', op: 'register-link' })).data as { url: string }).url);
    await page.getByRole('button', { name: 'Register passkey' }).click();
    await expect.poll(async () => page.getByRole('status').textContent()).toContain('Registered');
    addRequest(db, { id: 'first', projectId: 'project', subject: { ask: 'x' }, view: 'Allow the first thing?', requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    // An agent's text full of markup: shown as text, never run or turned into elements (ASVS V3.2.2).
    const markup = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script><b>bold</b>';
    addRequest(db, { id: 'markup', projectId: 'project', subject: { ask: 'y' }, view: markup, requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    await page.goto(((await ask(control, { id: 'c', op: 'console-link' })).data as { url: string }).url);
    // Structure people and assistive technology rely on.
    expect(await page.getAttribute('html', 'lang')).toBe('en');
    expect(await page.getByRole('heading', { level: 1 }).textContent()).toBe('AAS console: novelist');
    for (const name of ['Waiting for you', 'Groups', 'Libraries installed', 'Living library']) expect(await page.getByRole('heading', { level: 2, name }).count()).toBe(1);
    expect(await page.getByRole('cell', { name: 'g', exact: true }).count()).toBe(1);
    expect(await page.locator('pre', { hasText: '<img src=x' }).textContent()).toBe(markup);
    expect(await page.evaluate("({ pwned: window.pwned ?? null, img: document.querySelectorAll('main img').length, b: document.querySelectorAll('main b').length })")).toEqual({ pwned: null, img: 0, b: 0 });
    // By keyboard alone: focus the approve button and press Enter.
    await page.getByRole('button', { name: 'Approve first' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => page.getByRole('status').textContent()).toBe('Approved first.');
    expect(decision(db, 'first')?.decision).toBe('approve');
    // Nothing loads from elsewhere: no request leaves the page's own origin.
    const origin = new URL(page.url()).origin;
    const away: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(origin)) away.push(r.url());
    });
    await page.reload();
    expect(away).toEqual([]);
    // DNS rebinding: the same server under another name answers nothing.
    const rebound = await page.goto(page.url().replace('localhost', 'rebound.test'));
    expect(rebound?.status()).toBe(421);
    await context.close();
    await s.close();
  });
});
