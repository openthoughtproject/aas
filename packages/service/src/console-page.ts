import { SCRIPT } from './console-script.js';
import { STYLE } from './console-style.js';

/**
 * The console page (aas docs/console-plan.md): one HTML document, its one script and style under the nonce the
 * server gives. It loads nothing from elsewhere and builds everything it shows with textContent, so nothing a project
 * holds (a request's text, a file name, an agent's words) can become markup or script. Until the first answer comes,
 * the page shows the shape of what is coming.
 */
export function consolePage(nonce: string): string {
  const mark = '<svg class="mark" viewBox="0 0 28 28" aria-hidden="true" focusable="false"><rect class="m-o" x="0" y="0" width="28" height="28" rx="8.5"/><rect class="m-i" x="5.5" y="5.5" width="17" height="17" rx="5.5"/><rect class="m-c" x="10.25" y="10.25" width="7.5" height="7.5" rx="2.4"/></svg>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>AAS console</title>
<style nonce="${nonce}">${STYLE}</style>
</head><body>
<a class="skip" href="#view">Skip to the content</a>
<div class="app">
  <aside class="side" aria-label="Console">
    <a class="brand" href="#home">${mark}<span class="brand-t">AAS<small>Console</small></span></a>
    <div id="switcher" class="switcher"></div>
    <nav class="nav" id="nav" aria-label="Sections"></nav>
    <div class="side-foot" id="side-foot"></div>
  </aside>
  <div class="main-col">
    <header class="top" id="top"><span class="top-brand">${mark}</span></header>
    <main id="view" tabindex="-1">
      <div class="page loading" aria-busy="true" aria-label="Loading">
        <div class="sk sk-eyebrow"></div><div class="sk sk-hero"></div>
        <div class="kpis"><div class="kpi sk-box"></div><div class="kpi sk-box"></div><div class="kpi sk-box"></div><div class="kpi sk-box"></div></div>
        <div class="sk sk-card"></div>
      </div>
    </main>
  </div>
  <nav class="tabs" id="tabs" aria-label="Sections"></nav>
</div>
<div id="toasts" class="toasts" role="status" aria-live="polite"></div>
<div id="tip" class="tip" aria-hidden="true"></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
