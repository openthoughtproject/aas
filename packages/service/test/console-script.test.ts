import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { consolePage } from '../src/console-page.js';
import { SCRIPT } from '../src/console-script.js';

describe('the console page', () => {
  it('is one script that parses, and one page that loads nothing from anywhere else', () => {
    expect(() => new Script(SCRIPT)).not.toThrow();
    const page = consolePage('n0nce');
    expect(page).toContain('<script nonce="n0nce">');
    expect(page).toContain('<style nonce="n0nce">');
    expect(page).not.toMatch(/\s(src|href)="(https?:)?\/\//);
    // Markup is built from strings only for the page's own icons and pictures; data goes in as text.
    expect(SCRIPT.match(/innerHTML/g)).toHaveLength(1);
    expect(SCRIPT).not.toMatch(/insertAdjacentHTML|outerHTML|document\.write|eval\(|new Function/);
  });
});
