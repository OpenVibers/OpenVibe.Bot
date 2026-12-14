'use strict';
// The robot directory's way-to-connect badges read on light and dark themes (12-13, UI note #919, Bright: Server-side
// 1.98:1, Phone 2.45:1, Simulated 2.52:1; their violet, pink and sky were made for dark pages). In real Chrome with the
// served directory.css: each badge on the lightest and darkest pages and cards of the built-in themes, at 4.5:1 or better.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('directory-badges-chrome: skipped'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'directory.css'), 'utf8');
// [mode, page colour]: Bright, Nord Light, Catppuccin Latte, Gruvbox Light; Nord's card, Abyss, Vibe, Dracula.
const PAGES = [['light', '#ffffff'], ['light', '#eceff4'], ['light', '#eff1f5'], ['light', '#fbf1c7'],
    ['dark', '#3b4252'], ['dark', '#000000'], ['dark', '#0f172a'], ['dark', '#282a36']];
const page = (mode, bg) => `<!doctype html><html data-theme-mode="${mode}"><head><style>body{margin:0;background:${bg}}</style>
<link rel="stylesheet" href="/directory.css"></head><body>
<span class="dir-badge dir-browser">Simulated</span><span class="dir-badge dir-phone">Phone</span><span class="dir-badge dir-server">Server-side</span>
<canvas id="c" width="1" height="1"></canvas></body></html>`;
let current = page('light', '#ffffff');
const server = http.createServer((req, res) => {
    if (req.url === '/directory.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(current);
});
const measure = `(() => {
    const g = document.getElementById('c').getContext('2d', { willReadFrequently: true });
    const rgb = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const Y = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const bg = rgb(getComputedStyle(document.body).backgroundColor);
    return [...document.querySelectorAll('.dir-badge')].map((e) => { const fg = rgb(getComputedStyle(e).color); const [x, y] = [Y(fg), Y(bg)].sort((m, n) => n - m); return [e.textContent, +((x + 0.05) / (y + 0.05)).toFixed(2)]; });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-badges-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 800, height: 300 });
        const low = [];
        let worst = 99;
        for (const [mode, bg] of PAGES) {
            current = page(mode, bg);
            await p.goto(`http://127.0.0.1:${server.address().port}/?${mode}${bg.slice(1)}`, { maxMs: 6000 });
            for (const [name, r] of await p.evaluate(measure)) { worst = Math.min(worst, r); if (r < 4.5) low.push(`${name} on ${bg} (${mode}) ${r}:1`); }
        }
        assert.deepStrictEqual(low, [], `badges under 4.5:1:\n${low.join('\n')}`);
        console.log(`directory-badges-chrome: the three badges read at ${worst}:1 or better on ${PAGES.length} light and dark pages`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
