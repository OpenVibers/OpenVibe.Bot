'use strict';
/**
 * A game's sheets keep above the player's own controls (12-21, the owner's screenshot of Maticus's cockpit: "the z index
 * fighting needs to be improved with the game vs video/live controls"; Join lay under the scrub bar). The page around the
 * overlay says once how high its controls are, and after a refresh or a change of view it says it BEFORE the stage has
 * loaded: the number was dropped, and the sheet opened at the very bottom. In Chrome: said before, said after, changed
 * while the sheet is open, and on a short player, where the choices scroll and Join and Close stay in reach.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-above-player-bar-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const page = (origin) => `<!doctype html><html data-ov-motion="off"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/panel/panel.css"></head>
<body style="margin:0;background:#345"><main id="panel" data-robot-id="rbt_x" data-parent-origins="${origin}"></main>
<div class="bot-overlay" data-bot-overlay></div>
<div id="bar" style="position:fixed;left:0;right:0;bottom:0;height:90px;z-index:10;background:rgba(200,0,0,.4)"></div>
<script src="/panel/stage-art.js"></script><script src="/panel/stage-view.js"></script></body></html>`;
const GAME = { type: 'stage', elements: [], game: { element: 'g1', name: 'Shrimp Quest', join: 'Pick your shrimp', can_play: true, running: true, playing: false, tick_hz: 10, n: 0,
    styles: ['micro', 'glass', 'red', 'snail', 'mech'].map((k) => ({ key: k, label: `${k} shrimp` })), view: { sprites: [] } } };
const FACTS = `(() => {
    const r = (s) => { const n = document.querySelector(s); if (!n) return null; const b = n.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) === n, at: (document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) || {}).className }; };
    const s = document.querySelector('.stage-sheet');
    return JSON.stringify({ sheet: r('.stage-sheet'), join: r('.stage-go'), close: r('.stage-sheet .stage-x'), h: innerHeight, scrolls: !!s && s.scrollHeight > s.clientHeight + 1 });
})()`;

(async () => {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(`http://${req.headers.host}`)); }
        const file = path.join(__dirname, '..', 'public', u.pathname.replace(/^\/panel\//, ''));
        if (!u.pathname.startsWith('/panel/') || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-bar-'));
    const browser = await h.launch({ tmpDir: tmp });
    const open = async (width, height, { before = null } = {}) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!window.OVStage')), { timeout: 8000, every: 50 });
        // The page around the overlay; here it is the same window, which is its own parent.
        const say = (px) => p.evaluate(`new Promise((ok) => { addEventListener('message', () => setTimeout(ok, 0), { once: true }); postMessage({ type: 'ov-bot-safe', robot_id: 'rbt_x', bottom: ${px} }, location.origin); })`);
        if (before != null) await say(before);
        await p.evaluate(`OVStage.connect(() => {}); OVStage.onFrame(${JSON.stringify(GAME)})`);
        await h.eventually(async () => assert.ok(await p.evaluate(`[...document.querySelectorAll('.stage-bar button')].some((b) => /^Play/.test(b.textContent))`)), { timeout: 8000, every: 50 });
        const picker = () => p.evaluate(`[...document.querySelectorAll('.stage-bar button')].find((b) => /^Play/.test(b.textContent)).click()`);
        const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64')); };
        return { p, say, picker, shot, facts: async () => JSON.parse(await p.evaluate(FACTS)) };
    };
    const above = (f, bar, why) => {
        assert.ok(f.sheet && f.sheet.bottom <= f.h - bar, `${why}: the sheet ends at ${f.sheet && f.sheet.bottom}, the controls start at ${f.h - bar}`);
        assert.ok(f.sheet.top >= 0 && f.join.hit && f.close.hit, `${why}: Join and Close take the press: ${JSON.stringify(f)}`);
    };
    try {
        const early = await open(1280, 720, { before: 90 });
        await early.picker();
        above(await early.facts(), 90, 'said before the stage was there');
        await early.shot('stage-wide');
        await early.say(130);
        above(await early.facts(), 130, 'the controls grew while the sheet was open');

        const late = await open(1280, 720);
        await late.say(90);
        await late.picker();
        above(await late.facts(), 90, 'said after');

        const small = await open(640, 330, { before: 90 });
        await small.picker();
        const f = await small.facts();
        assert.ok(f.scrolls, 'five choices do not fit a short player');
        above(f, 90, 'a short player');
        await small.shot('stage-short');
        await small.p.evaluate(`document.querySelector('.stage-sheet').scrollTop = 9999`);
        above(await small.facts(), 90, 'and scrolled to its end');
        console.log('stage-above-player-bar-chrome: Join stays above the player\'s controls, whenever the page says how high they are');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
