/**
 * The console's styles (aas docs/console-plan.md): one design system, system fonts only, light and dark, laptop and
 * phone, quiet motion that stops when the system asks for less. Plain CSS under the page's nonce; nothing in it loads
 * anything.
 */
export const STYLE = String.raw`
/* ── Tokens ─────────────────────────────────────────────────────────────────────────────────────────────── */
:root{
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI Variable Text","Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif;
  --display:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI Variable Display","Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,"JetBrains Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --bg:#F5F5F7; --glow:rgba(94,86,240,.075); --panel:#FFFFFF; --panel-2:#FAFAFB; --sunk:#F0F0F3; --raise:#FFFFFF;
  --hover:rgba(17,18,28,.045); --press:rgba(17,18,28,.075);
  --line:rgba(17,18,28,.085); --line-2:rgba(17,18,28,.14); --line-3:rgba(17,18,28,.22);
  --ink:#111219; --ink-2:#4A4D5B; --ink-3:#6B6E79; --ink-4:#A1A3AE;
  --accent:#5E56F0; --accent-2:#4B43DB; --accent-ink:#FFFFFF; --accent-soft:rgba(94,86,240,.10); --accent-line:rgba(94,86,240,.32);
  --ok:#0F7D58; --ok-soft:rgba(15,125,88,.10); --warn:#A85805; --warn-soft:rgba(232,140,20,.14); --bad:#C82835; --bad-soft:rgba(204,43,55,.09);
  --mute:#7A7D8B; --mute-soft:rgba(122,125,139,.12); --seal:#9B6A0E;
  --add-row:rgba(15,125,88,.075); --add-mark:rgba(15,125,88,.22); --del-row:rgba(204,43,55,.065); --del-mark:rgba(204,43,55,.2);
  --shadow-1:0 1px 2px rgba(17,18,28,.04),0 0 0 1px var(--line);
  --shadow-2:0 1px 2px rgba(17,18,28,.04),0 8px 24px -6px rgba(17,18,28,.10),0 0 0 1px var(--line);
  --shadow-3:0 30px 80px -16px rgba(17,18,28,.35),0 0 0 1px var(--line-2);
  --scrim:rgba(17,18,28,.32);
  --r-1:8px; --r-2:12px; --r-3:16px; --r-4:22px;
  --ease:cubic-bezier(.2,.8,.2,1); --spring:cubic-bezier(.34,1.4,.64,1);
  --side:252px;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){
  --bg:#08080B; --glow:rgba(124,117,255,.11); --panel:#111116; --panel-2:#15151B; --sunk:#0C0C10; --raise:#1A1A21;
  --hover:rgba(255,255,255,.05); --press:rgba(255,255,255,.08);
  --line:rgba(255,255,255,.075); --line-2:rgba(255,255,255,.12); --line-3:rgba(255,255,255,.2);
  --ink:#EDEDF2; --ink-2:#A9AAB6; --ink-3:#7E7F8D; --ink-4:#575865;
  --accent:#8F89FF; --accent-2:#A6A1FF; --accent-ink:#0D0B22; --accent-soft:rgba(143,137,255,.14); --accent-line:rgba(143,137,255,.38);
  --ok:#3BCB8E; --ok-soft:rgba(59,203,142,.13); --warn:#F3AC40; --warn-soft:rgba(243,172,64,.14); --bad:#FF6B70; --bad-soft:rgba(255,107,112,.13);
  --mute:#8A8B98; --mute-soft:rgba(138,139,152,.14); --seal:#E7B956;
  --add-row:rgba(59,203,142,.08); --add-mark:rgba(59,203,142,.26); --del-row:rgba(255,107,112,.08); --del-mark:rgba(255,107,112,.26);
  --shadow-1:0 0 0 1px var(--line),inset 0 1px 0 rgba(255,255,255,.025);
  --shadow-2:0 0 0 1px var(--line),inset 0 1px 0 rgba(255,255,255,.03),0 12px 32px -8px rgba(0,0,0,.6);
  --shadow-3:0 0 0 1px var(--line-2),0 40px 100px -20px rgba(0,0,0,.85);
  --scrim:rgba(0,0,0,.6);
  color-scheme:dark;
}}
:root[data-theme="dark"]{
  --bg:#08080B; --glow:rgba(124,117,255,.11); --panel:#111116; --panel-2:#15151B; --sunk:#0C0C10; --raise:#1A1A21;
  --hover:rgba(255,255,255,.05); --press:rgba(255,255,255,.08);
  --line:rgba(255,255,255,.075); --line-2:rgba(255,255,255,.12); --line-3:rgba(255,255,255,.2);
  --ink:#EDEDF2; --ink-2:#A9AAB6; --ink-3:#7E7F8D; --ink-4:#575865;
  --accent:#8F89FF; --accent-2:#A6A1FF; --accent-ink:#0D0B22; --accent-soft:rgba(143,137,255,.14); --accent-line:rgba(143,137,255,.38);
  --ok:#3BCB8E; --ok-soft:rgba(59,203,142,.13); --warn:#F3AC40; --warn-soft:rgba(243,172,64,.14); --bad:#FF6B70; --bad-soft:rgba(255,107,112,.13);
  --mute:#8A8B98; --mute-soft:rgba(138,139,152,.14); --seal:#E7B956;
  --add-row:rgba(59,203,142,.08); --add-mark:rgba(59,203,142,.26); --del-row:rgba(255,107,112,.08); --del-mark:rgba(255,107,112,.26);
  --shadow-1:0 0 0 1px var(--line),inset 0 1px 0 rgba(255,255,255,.025);
  --shadow-2:0 0 0 1px var(--line),inset 0 1px 0 rgba(255,255,255,.03),0 12px 32px -8px rgba(0,0,0,.6);
  --shadow-3:0 0 0 1px var(--line-2),0 40px 100px -20px rgba(0,0,0,.85);
  --scrim:rgba(0,0,0,.6);
  color-scheme:dark;
}

/* ── Base ───────────────────────────────────────────────────────────────────────────────────────────────── */
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--font);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;-webkit-tap-highlight-color:transparent;text-rendering:optimizeLegibility}
body::before{content:"";position:fixed;inset:0 0 auto 0;height:520px;background:radial-gradient(900px 420px at 62% -160px,var(--glow),transparent 70%);pointer-events:none;z-index:0}
h1,h2,h3,p{margin:0}
h1,h2,h3{text-wrap:balance;font-family:var(--display)}
p{text-wrap:pretty}
a{color:inherit;text-decoration:none}
button{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;text-align:inherit}
button:disabled{cursor:not-allowed}
input,textarea{font:inherit;color:inherit}
code,.mono,kbd,pre{font-family:var(--mono)}
code,.mono{font-size:.9em;letter-spacing:-.01em}
ol,ul{margin:0;padding:0;list-style:none}
::selection{background:var(--accent-soft)}
:focus{outline:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.ic{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round;flex:none;display:block}
.ic.sm{width:16px;height:16px}
.art{width:120px;height:120px;color:var(--accent);display:block}
.tnum{font-variant-numeric:tabular-nums}
.dim{color:var(--ink-3)} .small{font-size:12.5px} .strong{font-weight:600}
.ok-t{color:var(--ok)} .warn-t{color:var(--warn)} .bad-t{color:var(--bad)}
.tone-ok{color:var(--ok)} .tone-bad{color:var(--bad)} .tone-warn{color:var(--warn)} .tone-run{color:var(--accent)} .tone-mute{color:var(--ink-3)}
.skip{position:absolute;left:12px;top:-60px;z-index:100;background:var(--accent);color:var(--accent-ink);padding:8px 14px;border-radius:var(--r-1);font-weight:600}
.skip:focus{top:12px}
kbd{display:inline-grid;place-items:center;min-width:19px;height:19px;padding:0 5px;border-radius:5px;background:var(--panel);box-shadow:0 0 0 1px var(--line-2),0 1px 0 var(--line-2);color:var(--ink-3);font-size:10.5px;font-weight:500;line-height:1}
.kbds{display:inline-flex;gap:3px;align-items:center}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:10px;border:3px solid transparent;background-clip:content-box}
::-webkit-scrollbar-thumb:hover{background:var(--line-3);background-clip:content-box;border:3px solid transparent}
::-webkit-scrollbar-track{background:transparent}

/* ── Frame ──────────────────────────────────────────────────────────────────────────────────────────────── */
.app{position:relative;z-index:1;display:grid;grid-template-columns:var(--side) minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:18px;padding:16px 12px 14px;border-right:1px solid var(--line);background:color-mix(in srgb,var(--panel) 72%,transparent);backdrop-filter:saturate(1.4) blur(18px);-webkit-backdrop-filter:saturate(1.4) blur(18px);overflow-y:auto}
.brand{display:flex;align-items:center;gap:10px;padding:4px 8px 2px}
.brand-t{display:flex;flex-direction:column;font-family:var(--display);font-weight:700;font-size:15px;letter-spacing:-.01em;line-height:1.15}
.brand-t small{font:500 11.5px var(--font);color:var(--ink-3);letter-spacing:0}
.mark{width:28px;height:28px;flex:none;display:block;filter:drop-shadow(0 2px 6px var(--accent-soft))}
.mark .m-o{fill:var(--accent)} .mark .m-i{fill:var(--panel)} .mark .m-c{fill:var(--accent)}
.switcher{display:flex;flex-direction:column;gap:4px}
.switch-btn{display:flex;align-items:center;gap:10px;width:100%;padding:7px 9px 7px 7px;border-radius:var(--r-2);background:var(--panel);box-shadow:var(--shadow-1);transition:box-shadow .15s}
.switch-btn:hover{box-shadow:0 0 0 1px var(--line-2),0 2px 8px -2px rgba(0,0,0,.08)}
.switch-btn>.ic{color:var(--ink-3);margin-left:auto}
.switch-main{display:flex;flex-direction:column;min-width:0;line-height:1.2}
.switch-l{font-size:11px;color:var(--ink-3)}
.switch-v{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.switch-menu{display:flex;flex-direction:column;gap:1px;padding:5px;border-radius:var(--r-2);background:var(--panel);box-shadow:var(--shadow-2);animation:drop .16s var(--ease)}
.switch-item{display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:var(--r-1);color:var(--ink-2)}
.switch-item:hover{background:var(--hover);color:var(--ink)}
.switch-item[aria-pressed="true"]{color:var(--ink);font-weight:600}
.switch-item>.ic{margin-left:auto;color:var(--accent)}
.switch-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.switch-item .count+.ic{margin-left:6px}
.nav{display:flex;flex-direction:column;gap:1px}
.nav-h{font-size:11px;font-weight:600;color:var(--ink-3);letter-spacing:.02em;padding:14px 10px 6px}
.nav-h:first-child{padding-top:2px}
.nav-a{position:relative;display:flex;align-items:center;gap:11px;padding:7px 10px;border-radius:9px;color:var(--ink-2);font-weight:520;transition:background .12s,color .12s}
.nav-a .ic{color:var(--ink-3);transition:color .12s}
.nav-a:hover{background:var(--hover);color:var(--ink)}
.nav-a:hover .ic{color:var(--ink-2)}
.nav-a[aria-current="page"]{background:var(--panel);color:var(--ink);font-weight:600;box-shadow:var(--shadow-1)}
.nav-a[aria-current="page"] .ic{color:var(--accent)}
.nav-k{margin-left:auto;opacity:0;transition:opacity .15s}
.nav-a:hover .nav-k,.nav-a:focus-visible .nav-k{opacity:1}
.count{margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--warn);color:#fff;font-size:11.5px;font-weight:700;display:inline-grid;place-items:center;font-variant-numeric:tabular-nums;box-shadow:0 2px 8px -2px var(--warn-soft)}
:root[data-theme="dark"] .count{color:#1A1003}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .count{color:#1A1003}}
.side-foot{margin-top:auto;display:flex;align-items:flex-end;justify-content:space-between;gap:8px;padding:10px 4px 0;border-top:1px solid var(--line)}
.health{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--ink-2);padding:4px 6px;border-radius:var(--r-1);min-width:0}
.health:hover{background:var(--hover)}
.health-row{display:flex;align-items:center;gap:7px;white-space:nowrap}
.health-row.dim{color:var(--ink-3)}
.side-tools{display:flex;gap:2px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ink-4);flex:none;display:inline-block}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
.dot.warn{background:var(--warn);box-shadow:0 0 0 3px var(--warn-soft)}
.dot.off{background:var(--ink-4)}
.dot.pulse{animation:pulse 2.4s ease-in-out infinite}
.icon-btn{width:32px;height:32px;border-radius:9px;display:inline-grid;place-items:center;color:var(--ink-3);flex:none;transition:background .12s,color .12s}
.icon-btn.sm{width:26px;height:26px;border-radius:7px}
.icon-btn:hover{background:var(--hover);color:var(--ink)}
.main-col{min-width:0;display:flex;flex-direction:column}
.top{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;height:54px;padding:0 max(20px,env(safe-area-inset-right)) 0 max(20px,env(safe-area-inset-left));background:color-mix(in srgb,var(--bg) 78%,transparent);backdrop-filter:saturate(1.5) blur(16px);-webkit-backdrop-filter:saturate(1.5) blur(16px)}
.top-brand{display:none}
.crumbs{display:flex;align-items:center;gap:4px;min-width:0;flex:1;font-size:13.5px}
.crumb{color:var(--ink-3);padding:4px 6px;border-radius:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px}
.crumb:hover{color:var(--ink);background:var(--hover)}
.crumb.here{color:var(--ink);font-weight:600}
.crumb-sep{color:var(--ink-4)}
.livebadge{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:550;color:var(--ink-3);padding:4px 10px;border-radius:20px;background:var(--panel);box-shadow:var(--shadow-1)}
.livebadge i{width:7px;height:7px;border-radius:50%;background:var(--ink-4)}
.livebadge.live i{background:var(--ok);animation:beacon 2s ease-out infinite}
.livebadge.offline{color:var(--warn)} .livebadge.offline i{background:var(--warn)}
.search{display:inline-flex;align-items:center;gap:9px;height:34px;padding:0 8px 0 11px;min-width:250px;border-radius:10px;background:var(--panel);box-shadow:var(--shadow-1);color:var(--ink-3);font-size:13px;transition:box-shadow .15s,color .15s}
.search:hover{color:var(--ink-2);box-shadow:0 0 0 1px var(--line-2),0 2px 10px -4px rgba(0,0,0,.12)}
.search-t{flex:1}
.top-theme{display:none}
main{position:relative;flex:1;min-width:0;padding:22px max(28px,env(safe-area-inset-right)) 96px max(28px,env(safe-area-inset-left))}
main:focus{outline:none}
.tabs{display:none}
.view{animation:rise .32s var(--ease) both}

/* ── Page, section, card ────────────────────────────────────────────────────────────────────────────────── */
.page{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:28px}
.page.narrow{max-width:780px}
.page.wide-page{max-width:1280px}
.page-head{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;padding-top:6px}
.page-head h1{font-size:30px;line-height:1.15;font-weight:700;letter-spacing:-.025em}
.page-head .sub{margin-top:8px;color:var(--ink-2);font-size:15px;max-width:640px}
.page-head-side{display:flex;gap:8px;flex:none}
.sec{display:flex;flex-direction:column;gap:12px}
.sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.sec-t{font-size:15px;font-weight:650;letter-spacing:-.01em}
.more-link{display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--ink-3);font-weight:550;padding:2px 4px;border-radius:6px;transition:color .12s,gap .15s}
.more-link:hover{color:var(--accent);gap:8px}
.card{background:var(--panel);border-radius:var(--r-3);box-shadow:var(--shadow-1);position:relative}
.card.pad{padding:18px 20px}
.card.list{display:flex;flex-direction:column;overflow:hidden}
.card.list>*+*{border-top:1px solid var(--line)}
.card.inset{margin-top:12px;box-shadow:0 0 0 1px var(--line);background:var(--panel-2)}
.lead-t{font-size:16px;font-weight:600;margin-bottom:6px}
.empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:40px 24px 36px}
.empty .art{margin-bottom:8px}
.empty-t{font-family:var(--display);font-size:17px;font-weight:650;letter-spacing:-.01em}
.empty-s{color:var(--ink-3);max-width:380px}
.empty .btn{margin-top:14px}
.note{display:flex;align-items:flex-start;gap:8px;color:var(--ink-3);font-size:13px}
.note .ic{margin-top:2px}

/* ── Controls ───────────────────────────────────────────────────────────────────────────────────────────── */
.btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:8px;height:34px;padding:0 14px;border-radius:10px;background:var(--panel);box-shadow:0 0 0 1px var(--line-2),0 1px 2px rgba(0,0,0,.05);color:var(--ink);font-weight:600;font-size:13.5px;white-space:nowrap;transition:background .12s,box-shadow .15s,transform .12s,opacity .15s;user-select:none}
.btn:hover{background:var(--panel-2);box-shadow:0 0 0 1px var(--line-3),0 2px 6px -2px rgba(0,0,0,.1)}
.btn:active{transform:translateY(1px) scale(.99)}
.btn:disabled{opacity:.5;transform:none}
.btn .kbds{margin-left:2px}
.btn .kbds kbd{background:transparent;box-shadow:0 0 0 1px currentColor;opacity:.55;color:inherit}
.btn.lg{height:42px;padding:0 18px;font-size:14.5px;border-radius:12px}
.btn.block{width:100%}
.btn.ghost{background:transparent;box-shadow:none;color:var(--ink-2)}
.btn.ghost:hover{background:var(--hover);color:var(--ink)}
.btn.primary{background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 88%,#fff),var(--accent));color:var(--accent-ink);box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 0 0 1px var(--accent-2),0 4px 14px -4px var(--accent-line)}
.btn.primary:hover{background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 80%,#fff),color-mix(in srgb,var(--accent) 94%,#fff));box-shadow:inset 0 1px 0 rgba(255,255,255,.26),0 0 0 1px var(--accent-2),0 8px 22px -6px var(--accent-line)}
.btn.danger{color:var(--bad);box-shadow:0 0 0 1px color-mix(in srgb,var(--bad) 35%,transparent)}
.btn.danger:hover{background:var(--bad-soft)}
.btn.danger-solid{background:var(--bad);color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,.2),0 0 0 1px color-mix(in srgb,var(--bad) 80%,#000)}
.btn.danger-solid:hover{background:color-mix(in srgb,var(--bad) 88%,#000)}
.btn.is-busy{pointer-events:none;opacity:1}
.btn.is-busy::after{content:"";position:absolute;inset:-4px;border-radius:15px;border:2px solid var(--accent);opacity:0;animation:ring-out 1.4s ease-out infinite}
.btn.seal.is-busy .ic{animation:breathe 1.4s ease-in-out infinite}
.pill{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px 0 8px;border-radius:11px;font-size:11.5px;font-weight:600;white-space:nowrap;background:var(--mute-soft);color:var(--ink-2);flex:none}
.pill-dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.run{background:var(--accent-soft);color:var(--accent)} .pill.run .pill-dot{animation:pulse 1.6s ease-in-out infinite}
.pill.ok{background:var(--ok-soft);color:var(--ok)} .pill.warn{background:var(--warn-soft);color:var(--warn)} .pill.bad{background:var(--bad-soft);color:var(--bad)} .pill.mute{color:var(--ink-3)}
.tag{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);font-size:11px;font-weight:600;color:var(--ink-2);flex:none;text-transform:capitalize}
.chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px 0 3px;border-radius:7px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);font-size:12px;font-weight:550;color:var(--ink-2);white-space:nowrap;flex:none;max-width:180px}
.chip span:last-child{overflow:hidden;text-overflow:ellipsis}
.avatar{--h:#5E56F0;display:inline-grid;place-items:center;width:30px;height:30px;border-radius:9px;flex:none;font-size:11.5px;font-weight:700;letter-spacing:.02em;color:var(--h);background:color-mix(in srgb,var(--h) 14%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--h) 22%,transparent)}
.avatar.sm{width:24px;height:24px;border-radius:7px;font-size:10px}
.avatar.xs{width:17px;height:17px;border-radius:5px;font-size:8.5px}
.avatar.all{--h:var(--ink-2)}
.hue-0{--h:#5E56F0}.hue-1{--h:#0E8F80}.hue-2{--h:#C27406}.hue-3{--h:#D13D6B}.hue-4{--h:#0B80C2}.hue-5{--h:#8B4CC4}.hue-6{--h:#2E8A45}.hue-7{--h:#D45F27}
:root[data-theme="dark"] .avatar{color:color-mix(in srgb,var(--h) 70%,#fff)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .avatar{color:color-mix(in srgb,var(--h) 70%,#fff)}}
.kind{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:9px;flex:none;color:var(--ink-2);background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line)}
.kind.lg{width:40px;height:40px;border-radius:12px}
.kind.accent{color:var(--accent);background:var(--accent-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 20%,transparent)}
.kind.warn{color:var(--warn);background:var(--warn-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warn) 22%,transparent)}
.kind.ok{color:var(--ok);background:var(--ok-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ok) 22%,transparent)}
.meter{position:relative;display:block;height:5px;border-radius:5px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);overflow:hidden;min-width:60px}
.meter i{position:absolute;inset:0 auto 0 0;border-radius:inherit;background:linear-gradient(90deg,color-mix(in srgb,var(--accent) 70%,transparent),var(--accent));transition:width .6s var(--ease)}
.meter.warn i{background:linear-gradient(90deg,color-mix(in srgb,var(--warn) 60%,transparent),var(--warn))}
.meter.bad i{background:linear-gradient(90deg,color-mix(in srgb,var(--bad) 60%,transparent),var(--bad))}
.ring{display:block;flex:none}
.ring-bg{fill:none;stroke:var(--sunk);stroke-width:4.5}
.ring-fg{fill:none;stroke:var(--accent);stroke-width:4.5;stroke-linecap:round;transition:stroke-dasharray .7s var(--ease)}
.ring.ok .ring-fg{stroke:var(--ok)} .ring.warn .ring-fg{stroke:var(--warn)} .ring.bad .ring-fg{stroke:var(--bad)}
.spark{display:block;width:100%;height:28px;overflow:visible}
.spark-line{fill:none;stroke:var(--accent);stroke-width:1.6;vector-effect:non-scaling-stroke;stroke-linejoin:round}
.spark-fill{fill:var(--accent-soft)}
.live-dot{width:8px;height:8px;border-radius:50%;background:var(--accent);flex:none;display:inline-block;animation:beacon-a 1.8s ease-out infinite}
.spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--line-2);border-top-color:var(--accent);animation:spin .8s linear infinite;display:inline-block;flex:none}
.check{display:inline-flex;align-items:center;gap:9px;font-size:13px;color:var(--ink-2);cursor:pointer;user-select:none}
input[type="checkbox"]{appearance:none;-webkit-appearance:none;width:17px;height:17px;margin:0;border-radius:5px;background:var(--panel);box-shadow:inset 0 0 0 1.5px var(--line-3);display:inline-grid;place-items:center;cursor:pointer;flex:none;transition:background .12s,box-shadow .12s}
input[type="checkbox"]::after{content:"";width:9px;height:5px;border:2px solid var(--accent-ink);border-top:0;border-right:0;transform:rotate(-45deg) translate(1px,-1px) scale(0);transition:transform .15s var(--spring)}
input[type="checkbox"]:checked{background:var(--accent);box-shadow:inset 0 0 0 1px var(--accent-2)}
input[type="checkbox"]:checked::after{transform:rotate(-45deg) translate(1px,-1px) scale(1)}
.switch{display:inline-flex;align-items:center;gap:9px;font-size:13px;color:var(--ink-2);cursor:pointer;user-select:none;position:relative}
.switch input{position:absolute;opacity:0;width:1px;height:1px}
.switch-ui{position:relative;width:32px;height:19px;border-radius:10px;background:var(--line-2);transition:background .18s}
.switch-ui::after{content:"";position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .22s var(--spring)}
.switch input:checked+.switch-ui{background:var(--accent)}
.switch input:checked+.switch-ui::after{transform:translateX(13px)}
.switch input:focus-visible+.switch-ui{outline:2px solid var(--accent);outline-offset:2px}
.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.fchip{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 10px 0 12px;border-radius:9px;color:var(--ink-2);font-size:13px;font-weight:550;box-shadow:inset 0 0 0 1px var(--line);transition:background .12s,color .12s,box-shadow .12s}
.fchip:hover{background:var(--hover);color:var(--ink)}
.fchip[aria-pressed="true"]{background:var(--ink);color:var(--bg);box-shadow:none}
.fchip-n{font-size:11.5px;opacity:.6;font-weight:600}
.fchip.bad[aria-pressed="true"]{background:var(--bad);color:#fff}
.searchbox{display:inline-flex;align-items:center;gap:8px;height:30px;padding:0 10px;border-radius:9px;box-shadow:inset 0 0 0 1px var(--line);color:var(--ink-3);margin-left:auto;transition:box-shadow .15s}
.searchbox:focus-within{box-shadow:inset 0 0 0 1px var(--accent-line),0 0 0 3px var(--accent-soft)}
.searchbox input{border:0;background:transparent;outline:none;width:180px;font-size:13px;color:var(--ink)}
.searchbox input::placeholder{color:var(--ink-3)}
.banner{display:flex;align-items:flex-start;gap:12px;padding:14px 16px;border-radius:var(--r-2);background:var(--panel);box-shadow:var(--shadow-1)}
.banner>.ic{margin-top:1px}
.banner b{display:block;font-weight:600}
.banner p{color:var(--ink-2);margin-top:2px}
.banner.ok{background:var(--ok-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ok) 25%,transparent)} .banner.ok>.ic{color:var(--ok)}
.banner.warn{background:var(--warn-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warn) 25%,transparent)} .banner.warn>.ic{color:var(--warn)}
.banner.bad{background:var(--bad-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--bad) 25%,transparent)} .banner.bad>.ic{color:var(--bad)}
.banner.mute>.ic{color:var(--ink-3)}
.banner.slim{padding:9px 14px;align-items:center;font-size:13px;margin-bottom:-8px}
.banner.big{padding:18px 20px}
.banner .cmd{margin-top:10px}
.callout{display:flex;align-items:center;gap:14px;padding:14px 16px;border-radius:var(--r-3);background:linear-gradient(90deg,var(--warn-soft),transparent 80%),var(--panel);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warn) 30%,transparent);transition:transform .15s var(--ease),box-shadow .15s}
.callout:hover{transform:translateY(-1px);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warn) 45%,transparent),0 8px 24px -10px var(--warn-soft)}
.callout-ic{display:grid;place-items:center;width:38px;height:38px;border-radius:11px;background:var(--warn-soft);color:var(--warn);flex:none}
.callout-main{display:flex;flex-direction:column;flex:1;min-width:0}
.callout-main span{color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.back-link{display:inline-flex;align-items:center;gap:5px;align-self:flex-start;font-size:13px;font-weight:550;color:var(--ink-3);padding:4px 8px 4px 4px;margin:-6px 0 -14px -4px;border-radius:7px}
.back-link:hover{color:var(--ink);background:var(--hover)}
.only-narrow{display:none}
.cmd{display:inline-flex;align-items:center;gap:6px;padding:4px 4px 4px 12px;border-radius:10px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);max-width:100%}
.cmd code{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cmd code::before{content:"$ ";color:var(--ink-4)}
.sk{display:block;border-radius:6px;background:linear-gradient(90deg,var(--sunk) 0%,var(--hover) 40%,var(--sunk) 80%);background-size:300% 100%;animation:shimmer 1.6s ease-in-out infinite}
.sk-ic{width:30px;height:30px;border-radius:9px;flex:none}
.sk-l{width:42%;height:12px;margin:3px 0 7px}
.sk-s{width:68%;height:10px}
.sk-eyebrow{width:140px;height:12px;margin-top:12px}
.sk-hero{width:min(520px,80%);height:34px;border-radius:9px}
.sk-box{height:118px}
.sk-card{height:220px;border-radius:var(--r-3)}

/* ── Home ───────────────────────────────────────────────────────────────────────────────────────────────── */
.hero{padding:12px 0 2px}
.eyebrow{font-size:12.5px;font-weight:600;color:var(--ink-3);letter-spacing:.01em;margin-bottom:8px}
.hero-t{font-size:38px;line-height:1.08;font-weight:720;letter-spacing:-.035em}
.hero-n{background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 55%,var(--warn)));-webkit-background-clip:text;background-clip:text;color:transparent;padding-right:.04em}
.hero-s{margin-top:10px;color:var(--ink-2);font-size:15px}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.kpi{position:relative;display:flex;flex-direction:column;gap:3px;padding:15px 16px 14px;border-radius:var(--r-3);background:var(--panel);box-shadow:var(--shadow-1);overflow:hidden;transition:transform .18s var(--ease),box-shadow .18s}
a.kpi:hover{transform:translateY(-2px);box-shadow:var(--shadow-2)}
.kpi-l{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;color:var(--ink-3)}
.kpi-v{display:flex;align-items:center;gap:9px;font-family:var(--display);font-size:28px;font-weight:700;letter-spacing:-.03em;line-height:1.2;margin-top:4px}
.kpi-v.kpi-ok{font-size:20px;letter-spacing:-.015em;min-height:34px}
.kpi-s{font-size:12.5px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi-spark{position:absolute;right:14px;top:18px;width:96px;opacity:.9}
.kpi.warn{background:linear-gradient(160deg,var(--warn-soft),transparent 60%),var(--panel)}
.kpi.warn .kpi-v{color:var(--warn)}
.home-grid{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:28px;align-items:start}
.home-main,.home-side{display:flex;flex-direction:column;gap:28px;min-width:0}
.home-side{position:sticky;top:76px}
.lrow{display:flex;align-items:center;gap:12px;padding:12px 16px;min-width:0;transition:background .12s}
a.lrow:hover{background:var(--hover)}
.lrow-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.lrow-t{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.lrow-t b{font-weight:600}
.lrow-s{color:var(--ink-3);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lrow-side{display:flex;align-items:center;gap:10px;flex:none}
.chev{color:var(--ink-4);transition:transform .15s var(--ease),color .15s}
a:hover>.chev{color:var(--ink-2);transform:translateX(2px)}
.calm-card{display:flex;align-items:center;gap:16px;padding:20px}
.calm-ic{display:grid;place-items:center;width:44px;height:44px;border-radius:13px;background:var(--accent-soft);color:var(--accent);flex:none}
.calm-main{flex:1}
.calm-main p{color:var(--ink-3);margin-top:2px}
.runs{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px}
.runcard{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-3);background:var(--panel);box-shadow:var(--shadow-1);transition:transform .18s var(--ease),box-shadow .18s;animation:rise .3s var(--ease) both}
.runcard:hover{transform:translateY(-2px);box-shadow:var(--shadow-2)}
.run-head{display:flex;align-items:center;gap:12px}
.run-ring{position:relative;display:grid;place-items:center}
.run-ring-t{position:absolute;font-size:10.5px;font-weight:700;color:var(--ink-2)}
.run-id{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.run-name{font-size:14.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.run-sub{display:flex;align-items:center;gap:10px}
.run-time{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--ink-3)}
.run-purpose{color:var(--ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.steps{display:flex;gap:3px}
.step{flex:1;height:6px;border-radius:3px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line)}
.step.ok{background:var(--ok);box-shadow:none}
.step.bad{background:var(--bad);box-shadow:none}
.step.warn{background:var(--warn);box-shadow:none}
.step.mute{background:var(--line-2);box-shadow:none}
.step.run{box-shadow:none;background:linear-gradient(90deg,var(--accent) 0%,color-mix(in srgb,var(--accent) 35%,transparent) 50%,var(--accent) 100%);background-size:200% 100%;animation:flow 1.6s linear infinite}
.run-foot{display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:13px}
.run-now{display:inline-flex;align-items:center;gap:6px;min-width:0;white-space:nowrap;overflow:hidden}
.run-now b{font-weight:600;overflow:hidden;text-overflow:ellipsis}
.run-spend{display:flex;flex-direction:column;align-items:flex-end;gap:5px;flex:none;min-width:120px}
.run-spend .meter{width:120px}
.feed{padding:6px 0}
.feed-i{display:flex;gap:11px;padding:9px 14px;position:relative}
.feed-i+.feed-i::before{content:"";position:absolute;left:27px;top:-9px;height:18px;width:1px;background:var(--line-2)}
.feed-ic{position:relative;z-index:1;display:grid;place-items:center;width:27px;height:27px;border-radius:50%;background:var(--panel);box-shadow:inset 0 0 0 1px var(--line-2);color:var(--ink-3);flex:none}
.feed-ic.ok{color:var(--ok);background:var(--ok-soft);box-shadow:none}
.feed-ic.bad{color:var(--bad);background:var(--bad-soft);box-shadow:none}
.feed-ic.warn{color:var(--warn);background:var(--warn-soft);box-shadow:none}
.feed-ic.run,.feed-ic.accent{color:var(--accent);background:var(--accent-soft);box-shadow:none}
.feed-ic .ic{width:14px;height:14px}
.feed-main{display:flex;flex-direction:column;min-width:0;padding-top:3px}
.feed-t{font-size:13px;line-height:1.4}
.feed-s{font-size:12px;color:var(--ink-3)}
.grow{display:grid;grid-template-columns:auto minmax(0,1fr) auto 150px auto;align-items:center;gap:14px;padding:13px 16px;transition:background .12s}
.grow:hover{background:var(--hover)}
.gicon{display:grid;place-items:center;width:30px;height:30px;border-radius:9px;background:var(--sunk);color:var(--ink-3)}
.gicon.ok{background:var(--ok-soft);color:var(--ok)} .gicon.bad{background:var(--bad-soft);color:var(--bad)} .gicon.warn{background:var(--warn-soft);color:var(--warn)} .gicon.run{background:var(--accent-soft);color:var(--accent)}
.grow-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.grow-top{display:flex;align-items:center;gap:9px;min-width:0}
.grow-purpose{color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.grow-meta{font-size:12.5px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.grow-tasks{display:flex;align-items:center;gap:8px}
.tdots{display:flex;gap:3px}
.tdot{width:7px;height:7px;border-radius:2px;background:var(--line-2)}
.tdot.ok{background:var(--ok)} .tdot.bad{background:var(--bad)} .tdot.warn{background:var(--warn)} .tdot.run{background:var(--accent);animation:pulse 1.4s infinite}
.grow-spend{display:flex;flex-direction:column;align-items:flex-end;gap:5px}
.grow-spend .meter{width:100%}

/* ── Waiting ────────────────────────────────────────────────────────────────────────────────────────────── */
.inbox{display:grid;grid-template-columns:380px minmax(0,1fr);gap:20px;align-items:start}
.inbox-list{display:flex;flex-direction:column;gap:10px;position:sticky;top:76px;max-height:calc(100vh - 100px)}
.inbox-tools{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 4px}
.inbox-keys{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--ink-3)}
.inbox-keys span{margin-right:6px}
.ritems{display:flex;flex-direction:column;gap:6px;overflow-y:auto;padding:4px;margin:-4px}
.ritem{position:relative;display:flex;align-items:flex-start;gap:4px;border-radius:var(--r-2);background:var(--panel);box-shadow:var(--shadow-1);transition:box-shadow .15s,background .15s,transform .2s var(--ease),opacity .2s}
.ritem:hover{box-shadow:0 0 0 1px var(--line-2),0 4px 14px -6px rgba(0,0,0,.12)}
.ritem.cur{box-shadow:0 0 0 1.5px var(--accent),0 6px 20px -8px var(--accent-line)}
.ritem.picked{background:linear-gradient(0deg,var(--accent-soft),var(--accent-soft)),var(--panel)}
.ritem.leaving{opacity:0;transform:translateX(16px) scale(.98)}
.ritem-check{padding:15px 0 14px 13px;display:flex;cursor:pointer}
.ritem-a{display:flex;gap:11px;padding:12px 14px 12px 8px;flex:1;min-width:0;border-radius:var(--r-2)}
.ritem-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.ritem-t{display:flex;align-items:center;gap:8px;min-width:0}
.ritem-t b{font-weight:600;white-space:nowrap}
.ritem-t .mono{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ritem-age{margin-left:auto;font-size:11.5px;color:var(--ink-3);white-space:nowrap;flex:none}
.ritem-s{font-size:13px;color:var(--ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.ritem-p{margin-top:4px}
.rdetail{display:flex;flex-direction:column;gap:18px;padding:24px 26px;border-radius:var(--r-4);background:var(--panel);box-shadow:var(--shadow-2);animation:rise .26s var(--ease) both;min-width:0}
.rdetail.placeholder{box-shadow:var(--shadow-1);animation:none}
.rd-head{display:flex;align-items:center;gap:14px}
.rd-head-main{display:flex;flex-direction:column;gap:6px;min-width:0}
.rd-t{font-size:21px;font-weight:700;letter-spacing:-.02em;line-height:1.25}
.rd-meta{display:flex;align-items:center;gap:7px;font-size:13px;flex-wrap:wrap}
.signed{position:relative;border-radius:var(--r-3);background:var(--panel-2);box-shadow:inset 0 0 0 1px var(--line-2);overflow:hidden}
.signed::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:linear-gradient(90deg,var(--accent),color-mix(in srgb,var(--accent) 30%,var(--seal)),var(--seal))}
.signed-head{display:flex;align-items:center;gap:8px;padding:13px 16px 11px;font-size:11.5px;font-weight:650;letter-spacing:.04em;text-transform:uppercase;color:var(--ink-3);border-bottom:1px dashed var(--line-2);background:repeating-linear-gradient(-45deg,transparent 0 6px,var(--hover) 6px 7px)}
.signed-head .ic{color:var(--accent)}
.signed-hash{margin-left:auto;text-transform:none;letter-spacing:0;font-weight:500;font-size:11.5px;color:var(--ink-3)}
.signed-body{padding:16px 18px 18px;font-size:15px;line-height:1.62}
.signed-body p{white-space:pre-wrap;word-break:break-word}
.signed-q{font-weight:650;font-size:16px;margin-bottom:6px}
.signed-json{margin:0;padding:16px 18px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-all;max-height:420px;overflow:auto;color:var(--ink-2)}
.rd-hint{display:flex;align-items:flex-start;gap:8px;color:var(--ink-2);font-size:13.5px}
.rd-hint .ic{color:var(--ink-3);margin-top:2px}
.rd-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;padding-top:4px}
.rd-actions .btn.primary{min-width:240px}
.rd-foot{display:flex;align-items:center;gap:6px;justify-content:flex-end;font-size:11.5px;color:var(--ink-3);margin-top:-6px;word-break:break-all}
.batch{position:fixed;left:calc(50% + var(--side) / 2);bottom:24px;z-index:30;display:flex;align-items:center;gap:10px;padding:8px 8px 8px 18px;border-radius:16px;background:color-mix(in srgb,var(--raise) 90%,transparent);backdrop-filter:blur(16px) saturate(1.5);-webkit-backdrop-filter:blur(16px) saturate(1.5);box-shadow:var(--shadow-3);transform:translateX(-50%);animation:batch-in .3s var(--spring) both}
.batch-n{font-size:14px}
.batch-s{color:var(--ink-3);font-size:12.5px;margin-right:6px}
.batch-item{display:flex;flex-direction:column;gap:8px}
.batch-item-h{display:flex;align-items:center;gap:8px;font-size:13px;flex-wrap:wrap}
.batch-item-h .icon-btn{margin-left:auto}

/* ── Start work ─────────────────────────────────────────────────────────────────────────────────────────── */
.start-grid{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px;align-items:start}
.composer{display:flex;flex-direction:column;gap:22px;padding:22px;border-radius:var(--r-4);background:var(--panel);box-shadow:var(--shadow-2)}
.field{display:flex;flex-direction:column;gap:10px}
.field-l{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:650;color:var(--ink-3)}
.choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px}
.choices.col{grid-template-columns:minmax(0,1fr)}
.choice{position:relative;display:flex;align-items:center;gap:11px;padding:11px 12px;border-radius:var(--r-2);box-shadow:inset 0 0 0 1px var(--line-2);transition:box-shadow .15s,background .15s;min-width:0}
.choice:hover{background:var(--hover)}
.choice[aria-pressed="true"]{box-shadow:inset 0 0 0 1.5px var(--accent),0 4px 16px -8px var(--accent-line);background:var(--accent-soft)}
.choice-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.choice-main b{font-weight:600}
.choice-main span{font-size:12.5px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.choice-main span.warn-t{color:var(--warn)}
.choice-check{color:var(--accent)}
.seg{display:inline-flex;padding:3px;border-radius:11px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);align-self:flex-start;gap:2px;max-width:100%}
.seg button{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 13px;border-radius:8px;font-size:13.5px;font-weight:550;color:var(--ink-3);transition:background .15s,color .15s,box-shadow .15s;white-space:nowrap}
.seg button:hover:not(:disabled){color:var(--ink)}
.seg button[aria-pressed="true"]{background:var(--panel);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.08),0 0 0 1px var(--line)}
.seg button:disabled{opacity:.45}
.seg-n{font-size:11px;padding:0 6px;border-radius:6px;background:var(--hover)}
.goalbox{border-radius:var(--r-3);box-shadow:inset 0 0 0 1px var(--line-2);background:var(--panel-2);transition:box-shadow .18s}
.goalbox:focus-within{box-shadow:inset 0 0 0 1.5px var(--accent),0 0 0 4px var(--accent-soft)}
.goal-in{display:block;width:100%;min-height:104px;max-height:320px;field-sizing:content;resize:vertical;border:0;outline:none;background:transparent;padding:16px 16px 6px;font-size:16.5px;line-height:1.55}
.goal-in::placeholder{color:var(--ink-3)}
.goal-foot{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 12px 10px 16px}
.goal-foot .dim{display:inline-flex;align-items:center;gap:5px}
.limits{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.presets{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.preset{height:32px;padding:0 12px;border-radius:9px;font-size:13px;font-weight:600;color:var(--ink-2);box-shadow:inset 0 0 0 1px var(--line-2);transition:background .12s,box-shadow .12s,color .12s}
.preset:hover{background:var(--hover);color:var(--ink)}
.preset[aria-pressed="true"]{background:var(--ink);color:var(--bg);box-shadow:none}
.stepper{display:inline-flex;align-items:center;height:32px;border-radius:9px;box-shadow:inset 0 0 0 1px var(--line-2)}
.stepper button{width:30px;height:32px;display:grid;place-items:center;color:var(--ink-3)}
.stepper button:hover{color:var(--ink)}
.stepper output{min-width:38px;text-align:center;font-weight:600;font-size:13px}
.money{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:9px;box-shadow:inset 0 0 0 1px var(--line-2);font-size:13px;color:var(--ink-3)}
.money:focus-within{box-shadow:inset 0 0 0 1.5px var(--accent),0 0 0 3px var(--accent-soft)}
.money input{border:0;outline:none;background:transparent;width:64px;text-align:right;font-weight:600;color:var(--ink);font-variant-numeric:tabular-nums}
.money.version input{width:110px;text-align:left;font-family:var(--mono)}
.flow{position:sticky;top:76px;display:flex;flex-direction:column;gap:14px;padding:20px;border-radius:var(--r-4);background:linear-gradient(180deg,var(--accent-soft),transparent 46%),var(--panel);box-shadow:var(--shadow-1)}
.flow-h{font-size:12.5px;font-weight:650;color:var(--ink-3)}
.flow-steps{display:flex;flex-direction:column}
.flow-step{position:relative;display:flex;gap:12px;padding:9px 0}
.flow-step+.flow-step::before{content:"";position:absolute;left:14px;top:-9px;height:18px;width:1.5px;background:var(--line-2)}
.flow-n{position:relative;z-index:1;display:grid;place-items:center;width:29px;height:29px;border-radius:50%;background:var(--panel);box-shadow:inset 0 0 0 1px var(--line-2);color:var(--ink-3);flex:none}
.flow-step.you .flow-n{background:var(--accent);color:var(--accent-ink);box-shadow:0 0 0 4px var(--accent-soft)}
.flow-main{display:flex;flex-direction:column;min-width:0;flex:1;padding-top:3px}
.flow-main b{font-weight:600;font-size:13.5px}
.flow-main span{font-size:12.5px;color:var(--ink-3)}
.flow-i{font-size:11px;color:var(--ink-3);padding-top:6px}
.flow-why{font-size:12.5px;text-align:center}

/* ── A group ────────────────────────────────────────────────────────────────────────────────────────────── */
.g-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px}
.g-head-main{display:flex;flex-direction:column;gap:8px;min-width:0}
.g-title{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.g-title h1{font-size:28px;font-weight:700;letter-spacing:-.03em;line-height:1.15}
.g-purpose{font-size:16px;color:var(--ink-2);max-width:760px}
.g-meta{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:13px}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.stat{display:flex;flex-direction:column;gap:6px;padding:15px 16px;border-radius:var(--r-3);background:var(--panel);box-shadow:var(--shadow-1);min-width:0}
.stat-l{font-size:12.5px;font-weight:600;color:var(--ink-3)}
.stat-v{font-family:var(--display);font-size:21px;font-weight:700;letter-spacing:-.02em;display:block;line-height:1.25}
.stat-s{font-size:12.5px;color:var(--ink-3);display:block}
.stat-row{display:flex;align-items:center;gap:12px}
.stat .meter{margin-top:4px}
.goal-row{display:flex;align-items:center;gap:12px;padding:13px 16px}
.legend{display:flex;gap:14px;font-size:12px;color:var(--ink-3);flex-wrap:wrap}
.legend-i{display:inline-flex;align-items:center;gap:6px}
.tr-key{width:10px;height:10px;border-radius:3px;background:var(--line-2)}
.tr-key.ok{background:var(--ok)} .tr-key.run{background:var(--accent)} .tr-key.bad{background:var(--bad)} .tr-key.warn{background:var(--warn)}
.trace{padding:12px 16px 14px;display:flex;flex-direction:column;gap:4px;overflow:hidden}
.tr-axis,.tr-row{display:grid;grid-template-columns:170px minmax(0,1fr);gap:14px;align-items:center}
.tr-ticks{position:relative;height:20px}
.tr-tick{position:absolute;top:0;transform:translateX(-50%);font-size:11px;color:var(--ink-3);white-space:nowrap}
.tr-tick:first-child{transform:none}
.tr-tick:last-child{transform:translateX(-100%)}
.tr-label{display:flex;align-items:center;gap:6px;min-width:0;font-size:13px}
.tr-name{font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tr-n{font-size:11.5px;color:var(--ink-3)}
.tr-lane{position:relative;height:28px;border-radius:7px;background:repeating-linear-gradient(90deg,var(--line) 0 1px,transparent 1px 25%),var(--panel-2);box-shadow:inset 0 0 0 1px var(--line)}
.tr-bar{position:absolute;top:5px;bottom:5px;min-width:6px;border-radius:5px;display:flex;align-items:center;padding:0 7px;overflow:hidden;background:var(--mute);color:#fff;cursor:default;transition:width .9s linear,left .3s}
.tr-bar.ok{background:linear-gradient(180deg,color-mix(in srgb,var(--ok) 85%,#fff),var(--ok))}
.tr-bar.bad{background:linear-gradient(180deg,color-mix(in srgb,var(--bad) 85%,#fff),var(--bad))}
.tr-bar.warn{background:linear-gradient(180deg,color-mix(in srgb,var(--warn) 85%,#fff),var(--warn))}
.tr-bar.run{background:repeating-linear-gradient(-45deg,var(--accent) 0 8px,color-mix(in srgb,var(--accent) 75%,#fff) 8px 16px);background-size:22.6px 22.6px;animation:stripes .8s linear infinite;box-shadow:0 0 14px -2px var(--accent-line)}
.tr-dur{font-size:10.5px;font-weight:650;white-space:nowrap;text-shadow:0 1px 1px rgba(0,0,0,.18)}
:root[data-theme="dark"] .tr-bar{color:#08080B}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .tr-bar{color:#08080B}}
:root[data-theme="dark"] .tr-dur{text-shadow:none}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .tr-dur{text-shadow:none}}
.tasks{display:flex;flex-direction:column}
.task{position:relative;display:flex;gap:14px;padding-bottom:16px}
.task:not(:last-child)::before{content:"";position:absolute;left:15px;top:34px;bottom:2px;width:1.5px;background:var(--line-2)}
.task.ok:not(:last-child)::before{background:color-mix(in srgb,var(--ok) 45%,var(--line-2))}
.task-node{position:relative;z-index:1;display:grid;place-items:center;width:31px;height:31px;border-radius:50%;background:var(--panel);box-shadow:inset 0 0 0 1.5px var(--line-2);color:var(--ink-3);font-size:12px;font-weight:650;flex:none}
.task.ok .task-node{background:var(--ok);color:#fff;box-shadow:0 0 0 4px var(--ok-soft)}
.task.bad .task-node{background:var(--bad);color:#fff;box-shadow:0 0 0 4px var(--bad-soft)}
.task.run .task-node{background:var(--accent-soft);box-shadow:inset 0 0 0 1.5px var(--accent)}
.task.warn .task-node{background:var(--warn-soft);color:var(--warn);box-shadow:inset 0 0 0 1.5px var(--warn)}
:root[data-theme="dark"] .task.ok .task-node,:root[data-theme="dark"] .task.bad .task-node{color:#08080B}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .task.ok .task-node,:root:not([data-theme="light"]) .task.bad .task-node{color:#08080B}}
.task-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:var(--r-3);background:var(--panel);box-shadow:var(--shadow-1)}
.task.run .task-body{box-shadow:0 0 0 1px var(--accent-line),0 8px 24px -12px var(--accent-line)}
.task-head{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.task-name{font-size:14.5px;font-weight:650}
.task-head .pill{margin-left:auto}
.task-purpose{color:var(--ink-2)}
.atts{display:flex;flex-direction:column;gap:8px;margin-top:2px}
.att{display:flex;flex-direction:column;gap:10px;padding:10px 12px;border-radius:var(--r-2);background:var(--panel-2);box-shadow:inset 0 0 0 1px var(--line)}
.att-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}
.att-n{font-weight:600}
.att-meta{display:inline-flex;align-items:center;gap:5px;color:var(--ink-3);font-size:12.5px}
.files{display:flex;flex-direction:column;gap:6px}
.files-head{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--ink-3);font-weight:550;flex-wrap:wrap}
.fkind{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;font-weight:650;text-transform:capitalize;background:var(--accent-soft);color:var(--accent);flex:none}
.fkind.added{background:var(--ok-soft);color:var(--ok)} .fkind.removed{background:var(--bad-soft);color:var(--bad)}
.files-head .fkind{text-transform:none}
.fdiff{border-radius:var(--r-2);background:var(--panel);box-shadow:0 0 0 1px var(--line);overflow:hidden}
.fhead{display:flex;align-items:center;gap:9px;width:100%;padding:9px 12px;font-size:13px;transition:background .12s}
.fhead:hover{background:var(--hover)}
.fhead .dim{color:var(--ink-3)}
.fchev{color:var(--ink-3);transition:transform .2s var(--ease)}
.fdiff.open .fchev{transform:rotate(90deg)}
.fdiff.open .fhead{border-bottom:1px solid var(--line);background:var(--panel-2)}
.fpath{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--mono);font-size:12.5px}
.fdir{color:var(--ink-3)}
.fname{font-weight:600}
.fstat{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:650;font-family:var(--mono)}
.add-t{color:var(--ok)} .del-t{color:var(--bad)}
.fbar{display:inline-flex;gap:2px}
.fbar i{width:7px;height:7px;border-radius:2px}
.fbar i.a{background:var(--ok)} .fbar i.d{background:var(--bad);opacity:.85}
.fbody{max-height:560px;overflow:auto}
.fnote{display:flex;align-items:center;gap:8px;padding:14px 16px;color:var(--ink-3);font-size:13px}
.dtable{font-family:var(--mono);font-size:12.5px;line-height:1.65;min-width:max-content}
.drow{display:grid;grid-template-columns:46px 46px 20px minmax(0,1fr);width:100%}
.dno{padding:0 8px;text-align:right;color:var(--ink-3);user-select:none;border-right:1px solid var(--line)}
.dsign{text-align:center;user-select:none;color:var(--ink-4)}
.dcode{white-space:pre;padding-right:24px;tab-size:4}
.drow.add{background:var(--add-row)} .drow.add .dsign{color:var(--ok)} .drow.add .dno{background:var(--add-row);color:var(--ok)}
.drow.del{background:var(--del-row)} .drow.del .dsign{color:var(--bad)} .drow.del .dno{background:var(--del-row);color:var(--bad)}
.drow.add mark{background:var(--add-mark);color:inherit;border-radius:3px;padding:1px 0}
.drow.del mark{background:var(--del-mark);color:inherit;border-radius:3px;padding:1px 0}
.drow.gap{display:flex;justify-content:center;padding:3px 0;background:var(--accent-soft);color:var(--accent);font-family:var(--font);font-size:12px;font-weight:600;border-block:1px solid var(--line);transition:filter .12s}
.drow.gap:hover{filter:brightness(.97)}
.dgap{display:inline-flex;align-items:center;gap:6px}

/* ── Library, record, machine ───────────────────────────────────────────────────────────────────────────── */
.lstep{display:flex;flex-direction:column;gap:12px}
.step-h{display:flex;align-items:center;gap:10px;font-size:15px;font-weight:650;letter-spacing:-.01em}
.step-n{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line-2);font-size:12px;font-weight:700;color:var(--ink-3)}
.step-h.done .step-n{background:var(--accent);color:var(--accent-ink);box-shadow:none}
.release-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.lstep .btn.seal{align-self:flex-start}
.chain{display:flex;flex-direction:column;gap:22px}
.day{display:flex;flex-direction:column;gap:10px}
.day-h{position:sticky;top:54px;z-index:5;display:flex;align-items:baseline;gap:10px;padding:8px 2px;font-size:13.5px;font-weight:650;background:linear-gradient(180deg,var(--bg) 70%,transparent)}
.day-h .dim{font-size:12px;font-weight:500}
.entries{overflow:hidden}
.entry+.entry{border-top:1px solid var(--line)}
.entry summary{list-style:none;cursor:pointer}
.entry summary::-webkit-details-marker{display:none}
.entry-row{display:flex;align-items:center;gap:12px;padding:10px 14px;transition:background .12s}
.entry-row:hover{background:var(--hover)}
.entry-time{font-size:12px;color:var(--ink-3);width:66px;flex:none;font-family:var(--mono)}
.entry-ic{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;background:var(--sunk);color:var(--ink-3);flex:none}
.entry-ic .ic{width:14px;height:14px}
.entry-ic.ok{background:var(--ok-soft);color:var(--ok)} .entry-ic.bad{background:var(--bad-soft);color:var(--bad)} .entry-ic.warn{background:var(--warn-soft);color:var(--warn)} .entry-ic.run,.entry-ic.accent{background:var(--accent-soft);color:var(--accent)}
.entry-t{flex:1;min-width:0;font-size:13.5px}
.entry-side{display:flex;align-items:center;gap:10px;flex:none}
.entry-seq{font-size:11.5px;color:var(--ink-3)}
.entry-chev{color:var(--ink-4);transition:transform .2s var(--ease)}
details[open]>.entry-row .entry-chev{transform:rotate(180deg)}
details[open]>.entry-row{background:var(--panel-2)}
.entry-body{padding:4px 14px 14px 92px;background:var(--panel-2);animation:drop .18s var(--ease)}
.entry-meta{display:flex;align-items:center;gap:10px;font-size:12px;margin-bottom:8px}
.entry-meta code{padding:2px 7px;border-radius:6px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line)}
.entry-meta .icon-btn{margin-left:auto}
.json{margin:0;padding:12px 14px;border-radius:var(--r-2);background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-all;color:var(--ink-2);max-height:360px;overflow:auto}
.verify{display:flex;align-items:center;gap:16px;padding:18px 20px;flex-wrap:wrap}
.verify-main{flex:1;min-width:240px}
.verify-main p{color:var(--ink-3);font-size:13px;margin-top:2px}
.machine-hero{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:18px;align-items:center;padding:22px 24px;background:radial-gradient(500px 200px at 0% 0%,var(--ok-soft),transparent 70%),var(--panel)}
.mh-ic{display:grid;place-items:center;width:52px;height:52px;border-radius:16px;background:var(--ok);color:#fff;box-shadow:0 0 0 6px var(--ok-soft),0 10px 30px -10px var(--ok)}
.mh-ic .ic{width:26px;height:26px}
.mh-ic.warn{background:var(--warn);box-shadow:0 0 0 6px var(--warn-soft)}
:root[data-theme="dark"] .mh-ic{color:#08080B}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .mh-ic{color:#08080B}}
.mh-main h2{font-size:20px;font-weight:700;letter-spacing:-.02em}
.mh-main p{color:var(--ink-2);margin-top:4px;max-width:520px}
.facts{display:grid;grid-template-columns:repeat(4,auto);gap:6px 26px;margin:0}
.facts dt{font-size:11.5px;color:var(--ink-3);font-weight:600}
.facts dd{margin:0;font-weight:650;font-size:14px}
.mgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:start}
.paths{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.path{display:inline-flex;align-items:center;height:21px;padding:0 7px;border-radius:6px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line);font:500 11.5px var(--mono);color:var(--ink-3);max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.path.w{color:var(--accent);background:var(--accent-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 22%,transparent)}
.lrow.proj{align-items:flex-start}
.paths-l{font-size:11px;font-weight:600;color:var(--ink-3);align-self:center;margin:0 2px 0 4px}
.paths-l:first-child{margin-left:0}
.engine-build{margin-top:10px}
.tablewrap{overflow-x:auto}
.table{width:100%;border-collapse:collapse;font-size:13px}
.table th{text-align:left;font-size:12px;font-weight:600;color:var(--ink-3);padding:11px 16px;border-bottom:1px solid var(--line);background:var(--panel-2)}
.table td{padding:11px 16px;border-bottom:1px solid var(--line)}
.table tr:last-child td{border-bottom:0}
.table tbody tr:hover td{background:var(--hover)}
.table .num{text-align:right}
.ended .app{display:block}
.ended .side,.ended .top,.ended .tabs{display:none}
.ended-card{max-width:520px;margin:12vh auto 0;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;padding:40px 32px;border-radius:var(--r-4);background:var(--panel);box-shadow:var(--shadow-2);animation:rise .4s var(--ease) both}
.ended-card h1{font-size:24px;letter-spacing:-.02em}
.ended-card p{color:var(--ink-2)}
.ended-card .art{color:var(--ink-3)}

/* ── Overlays ───────────────────────────────────────────────────────────────────────────────────────────── */
.toasts{position:fixed;right:20px;bottom:20px;z-index:60;display:flex;flex-direction:column;gap:8px;align-items:flex-end;pointer-events:none}
.toast{display:flex;align-items:center;gap:10px;max-width:420px;padding:11px 16px 11px 13px;border-radius:13px;background:var(--raise);color:var(--ink);box-shadow:var(--shadow-3);font-size:13.5px;font-weight:500;pointer-events:auto;animation:toast-in .32s var(--spring) both}
.toast .ic{flex:none}
.toast.ok .ic{color:var(--ok)} .toast.bad .ic{color:var(--bad)} .toast.info .ic{color:var(--accent)}
.toast.new .ic{color:var(--warn)}
.toast-a{display:inline-flex;align-items:center;gap:5px;margin-left:6px;padding:4px 8px 4px 10px;border-radius:8px;font-size:12.5px;font-weight:650;color:var(--accent);background:var(--accent-soft)}
.toast-a:hover{filter:brightness(1.1)}
.toast.out{animation:toast-out .22s var(--ease) both}
.tip{position:fixed;z-index:70;left:0;top:0;max-width:300px;padding:6px 10px;border-radius:8px;background:var(--ink);color:var(--bg);font-size:12px;font-weight:500;line-height:1.4;pointer-events:none;opacity:0;transform:translateY(3px);transition:opacity .12s,transform .12s}
.tip.show{opacity:1;transform:none}
dialog.modal{padding:0;border:0;color:var(--ink);background:var(--raise);border-radius:var(--r-4);box-shadow:var(--shadow-3);max-width:calc(100vw - 32px);animation:pop .22s var(--spring) both}
dialog.modal::backdrop{background:var(--scrim);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:fade .2s ease both}
dialog.confirm{width:440px}
.modal-body{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:24px 24px 18px}
.modal-ic{display:grid;place-items:center;width:42px;height:42px;border-radius:12px;background:var(--accent-soft);color:var(--accent);margin-bottom:6px}
.modal-ic.bad{background:var(--bad-soft);color:var(--bad)}
.modal-t{font-size:18px;font-weight:700;letter-spacing:-.015em}
.modal-s{color:var(--ink-2)}
.modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:14px 18px;border-top:1px solid var(--line);background:var(--panel-2)}
dialog.palette{width:660px;margin-top:11vh;overflow:hidden}
.pal-top{display:flex;align-items:center;gap:12px;padding:16px 18px;border-bottom:1px solid var(--line);color:var(--ink-3)}
.pal-in{flex:1;border:0;outline:none;background:transparent;font-size:17px;color:var(--ink);letter-spacing:-.01em;min-width:0}
.pal-in::placeholder{color:var(--ink-3)}
.pal-list{max-height:min(440px,56vh);overflow-y:auto;padding:6px}
.pal-h{font-size:11.5px;font-weight:650;color:var(--ink-3);padding:10px 12px 5px;letter-spacing:.02em}
.pal-item{display:flex;align-items:center;gap:12px;padding:9px 12px;border-radius:10px;cursor:pointer;scroll-margin:8px}
.pal-item:hover{background:var(--hover)}
.pal-item[aria-selected="true"]{background:var(--accent-soft)}
.pal-item[aria-selected="true"] .pal-ic{color:var(--accent);background:var(--panel)}
.pal-ic{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;background:var(--sunk);color:var(--ink-3);flex:none}
.pal-main{display:flex;flex-direction:column;min-width:0;flex:1}
.pal-t{font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pal-s{font-size:12px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pal-none{padding:28px;text-align:center;color:var(--ink-3)}
.pal-foot{display:flex;align-items:center;gap:6px;padding:10px 16px;border-top:1px solid var(--line);font-size:12px;color:var(--ink-3);background:var(--panel-2)}
.pal-foot span{margin-right:10px}
dialog.help{width:720px}
.help-head{display:flex;align-items:center;justify-content:space-between;padding:18px 20px 6px}
.help-head h2{font-size:18px;letter-spacing:-.015em}
.help-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:22px;padding:12px 20px 22px}
.help-grid h3{font-size:12px;font-weight:650;color:var(--ink-3);margin-bottom:8px;font-family:var(--font)}
.help-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0;font-size:13px;color:var(--ink-2)}
dialog.sheet{width:100%;max-width:100%;margin:auto 0 0;border-radius:var(--r-4) var(--r-4) 0 0;animation:sheet-in .3s var(--ease) both}
.sheet-body{display:flex;flex-direction:column;padding:8px 10px calc(14px + env(safe-area-inset-bottom))}
.sheet-h{font-size:12px;font-weight:650;color:var(--ink-3);padding:12px 12px 6px}
.sheet-a{display:flex;align-items:center;gap:14px;padding:14px 12px;border-radius:12px;font-size:15px;font-weight:550}
.sheet-a:hover{background:var(--hover)}
.sheet-a>.ic:last-child{margin-left:auto;color:var(--ink-4)}

/* ── Motion ─────────────────────────────────────────────────────────────────────────────────────────────── */
@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes drop{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes pop{from{opacity:0;transform:translateY(8px) scale(.975)}to{opacity:1;transform:none}}
@keyframes sheet-in{from{transform:translateY(100%)}to{transform:none}}
@keyframes toast-in{from{opacity:0;transform:translateY(12px) scale(.96)}to{opacity:1;transform:none}}
@keyframes toast-out{to{opacity:0;transform:translateX(16px)}}
@keyframes batch-in{from{opacity:0;transform:translate(-50%,16px) scale(.96)}to{opacity:1;transform:translateX(-50%)}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.45}}
@keyframes beacon{0%{box-shadow:0 0 0 0 var(--ok-soft)}70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}
@keyframes beacon-a{0%{box-shadow:0 0 0 0 var(--accent-line)}70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}
@keyframes ring-out{0%{opacity:.7;transform:scale(.98)}100%{opacity:0;transform:scale(1.08)}}
@keyframes breathe{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.15);opacity:.75}}
@keyframes shimmer{0%{background-position:100% 0}100%{background-position:-100% 0}}
@keyframes flow{0%{background-position:100% 0}100%{background-position:-100% 0}}
@keyframes stripes{to{background-position:22.6px 0}}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}

/* ── Smaller screens ────────────────────────────────────────────────────────────────────────────────────── */
@media (max-width:1180px){
  .home-grid{grid-template-columns:minmax(0,1fr)}
  .home-side{position:static}
  .start-grid{grid-template-columns:minmax(0,1fr)}
  .flow{position:static}
  .machine-hero{grid-template-columns:auto minmax(0,1fr)}
  .facts{grid-column:1 / -1;grid-template-columns:repeat(4,minmax(0,1fr))}
}
@media (max-width:1079px){
  .inbox{grid-template-columns:minmax(0,1fr)}
  .inbox-list{position:static;max-height:none}
  .inbox:not(.has-sel)>.rdetail{display:none}
  .inbox.has-sel>.inbox-list{display:none}
  .only-narrow{display:inline-flex}
  .rdetail{padding:20px}
  .rdetail .back-link{margin:-4px 0 0 -6px}
  .inbox-keys{display:none}
}
@media (max-width:900px){
  .app{grid-template-columns:minmax(0,1fr)}
  .side{display:none}
  .top{padding:0 16px;gap:10px}
  .top-brand{display:inline-flex}
  .top-brand .mark{width:26px;height:26px}
  .search{min-width:0;width:34px;padding:0;justify-content:center}
  .search-t,.search .kbds{display:none}
  .top-theme{display:inline-flex}
  .crumb{max-width:60vw}
  .crumb:not(.here),.crumb-sep{display:none}
  main{padding:16px max(16px,env(safe-area-inset-right)) calc(96px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
  .tabs{display:grid;grid-template-columns:repeat(5,1fr);position:fixed;left:0;right:0;bottom:0;z-index:40;padding:6px 6px calc(6px + env(safe-area-inset-bottom));background:color-mix(in srgb,var(--panel) 82%,transparent);backdrop-filter:saturate(1.5) blur(18px);-webkit-backdrop-filter:saturate(1.5) blur(18px);border-top:1px solid var(--line)}
  .tabs .nav-a{flex-direction:column;gap:3px;padding:6px 2px;font-size:11px;font-weight:550;justify-content:center;box-shadow:none;background:none}
  .tabs .nav-a[aria-current="page"]{color:var(--accent);box-shadow:none;background:none}
  .tabs .nav-a[aria-current="page"] .ic{color:var(--accent)}
  .tabs .count{position:absolute;top:0;left:calc(50% + 4px);margin:0;min-width:18px;height:18px;font-size:10.5px}
  .batch{left:16px;right:16px;bottom:calc(76px + env(safe-area-inset-bottom));transform:none;flex-wrap:wrap;animation:fade .2s both}
  .batch-s{display:none}
  .toasts{left:16px;right:16px;bottom:calc(80px + env(safe-area-inset-bottom));align-items:stretch}
  .toast{max-width:none}
  .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .mgrid{grid-template-columns:minmax(0,1fr)}
  .page-head{flex-direction:column;align-items:flex-start}
  .page-head h1{font-size:26px}
  .hero-t{font-size:30px}
  .help-grid{grid-template-columns:minmax(0,1fr)}
  .searchbox{margin-left:0;width:100%}
  .searchbox input{width:100%}
}
@media (max-width:620px){
  .grow{grid-template-columns:auto minmax(0,1fr) auto;gap:12px;padding:12px 14px}
  .grow-tasks,.grow-spend{display:none}
  .runs{grid-template-columns:minmax(0,1fr)}
  .limits{grid-template-columns:minmax(0,1fr)}
  .composer{padding:16px}
  .g-head{flex-direction:column}
  .tr-axis,.tr-row{grid-template-columns:96px minmax(0,1fr);gap:10px}
  .entry-body{padding-left:14px}
  .entry-time{width:auto}
  .entry-side .chip{display:none}
  .facts{grid-template-columns:repeat(2,minmax(0,1fr))}
  .machine-hero{grid-template-columns:minmax(0,1fr)}
  .rd-actions .btn{flex:1}
  .rd-actions .btn.primary{min-width:0}
  .btn .kbds,.goal-foot .kbds{display:none}
  .lrow-side .chip{display:none}
  .wide-only{display:none}
  .run-spend{min-width:0}
  .run-spend .meter{width:90px}
  .kpi-spark{display:none}
  .livebadge{display:none}
  .seg{display:flex;width:100%}
  .seg button{flex:1;justify-content:center;padding:0 8px}
  dialog.palette{margin-top:6vh}
}
`;
