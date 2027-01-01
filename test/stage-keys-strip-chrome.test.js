'use strict';
/**
 * A stage game's keys and the page around the frame (12-31, second half of OpenVibe.Live #2216): on a phone held upright
 * Live gives the keys a strip of their own under the picture once the frame says its game takes keys (ov-bot-keys).
 * In Chrome, with a small parent page of the test's own on another origin, the stage overlay framed over its picture:
 *   - the page hears ov-bot-keys { keys: true } once when the keys come and { keys: false } once when they go (the viewer
 *     left, the game changed to one without keys, the game stopped), and nothing more for the same state;
 *   - only the origins allowed to frame the panel hear it; a game without keys says nothing at all;
 *   - with the strip (390 px), the keys stand in it, 8 px from its foot, never over the picture; the page is told how
 *     high they stand (height), so a narrow phone (320 px, A and B on a row of their own) gets a strip they fit, and
 *     the cross the directions take after the next frame still fits; a refused press's line does not lift them; six
 *     buttons with long labels (the most a game may have) fit the 320 px Live allows at most;
 *   - an old page that answers nothing, or a page that gives no strip (a computer), keeps the keys where #962 puts them.
 * OV_SHOTS=<dir> keeps a picture of each, dark and light.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { stageGlyphs } = require('../server/web/render');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-keys-strip-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
// Live's strip (bot-embed.js keysRoom): the height the frame says, kept within 120–320 px; 190 when it says none.
const STRIP = 190;
const SHOW_KEYS = { tap: false, aim: false, keys: ['up', 'down', 'left', 'right', 'a', 'b'], a: 'Harvest', b: 'Water', buttons: [{ key: 'map', label: 'Map' }] };
// A game with every button it may have (server/stage/catalog.js MAX_BUTTONS, six), long labels: at 320 px they wrapped
// into three rows over the cross, taller than Live's cap (KEYS_MAX, 320 px), and the keys fell back over the picture.
const SIX_BUTTONS = { ...SHOW_KEYS, buttons: [1, 2, 3, 4, 5, 6].map((i) => ({ key: `boost${i}`, label: `Power boost ${i}` })) };
const TAPS = { tap: true, aim: false, keys: [] };
const stageOf = (input, { playing = true } = {}) => ({ type: 'stage', you: 'usr_x', elements: [], game: { element: 'g1', name: 'Show keys', join: 'Play', picker: 'none', can_play: true, running: true, playing,
    tick_hz: 10, n: 0, input, view: { sprites: [] } } });

// The panel's overlay, as Bot frames it under a stream: its parents are named, its socket is the test's (each key answered).
const framePage = (parents) => `<!doctype html><html class="embed-page bot-mode-overlay" data-ov-motion="off"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/panel/panel.css"></head>
<body class="embed-page bot-mode-overlay"><main id="panel" class="bot-surface" tabindex="0" data-robot-id="rbt_x" data-parent-origins="${parents}" data-stage><div class="bot-overlay" data-bot-overlay></div>${stageGlyphs()}</main>
<script src="/panel/stage-art.js"></script><script src="/panel/stage-view.js"></script>
<script>
window.refuse = false;
OVStage.connect((m) => { const no = window.refuse; setTimeout(() => OVStage.onFrame(no ? { type: 'stage_result', id: m.id, ok: false, error: 'Too fast, wait a moment.' } : { type: 'stage_result', id: m.id, ok: true }), 20); return true; });
OVStage.onFrame(JSON.parse(new URLSearchParams(location.search).get('stage')));
// The test's own channel to the frame (not Bot's): a new stage, or where the keys are drawn.
addEventListener('message', (e) => {
    if (e.source !== parent || !e.data || !e.data.test) return;
    if (e.data.test === 'stage') OVStage.onFrame(e.data.stage);
    // A key the game refuses: its line shows in the pad (padLine).
    if (e.data.test === 'refuse') { window.refuse = true; document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', bubbles: true })); }
    if (e.data.test === 'measure') {
        const r = (n) => { const b = n.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; };
        const pad = document.querySelector('.stage-pad');
        const line = document.querySelector('.stage-pad-line:not([hidden])');
        parent.postMessage({ test: 'measured', h: innerHeight, pad: pad ? r(pad) : null, tight: !!(pad && pad.classList.contains('is-tight')), line: line ? r(line) : null, room: !!document.querySelector('.stage-layer.has-keys-room'),
            keys: [...document.querySelectorAll('.stage-pad-key')].map((n) => ({ name: n.getAttribute('aria-label'), cut: n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1, ...r(n) })) }, '*');
    }
});
</script></body></html>`;

// A channel page, reduced: the picture 16:9 across the phone; the frame over it. A page that knows of keys (strip=1) reaches
// the frame STRIP px below the picture once told, and says where the picture is (ov-bot-video); an old one (old=1) says nothing.
const parentPage = ({ bot, stage, strip, old }) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root { color-scheme: light dark; --bg: #f6f6fa; --fg: #111; --line: #d0d0da; } @media (prefers-color-scheme: dark) { :root { --bg: #0b0b10; --fg: #eee; --line: #2a2a35; } }
html, body { margin: 0; background: var(--bg); color: var(--fg); font: 14px system-ui; }
.player { position: relative; width: 100%; aspect-ratio: 16 / 9; background: linear-gradient(135deg, #1b4d5c, #3c6e3a); }
.player.keys { clip-path: inset(0 0 calc(-1 * var(--strip)) 0); }
.player iframe { position: absolute; left: 0; top: 0; width: 100%; height: 100%; border: 0; }
.player.keys iframe { height: calc(100% + var(--strip)); }
.room { display: none; height: var(--strip); border-bottom: 1px solid var(--line); }
.player.keys + .room { display: block; }
.chat { padding: 12px; }
</style></head><body><div class="player" id="player"><iframe src="${bot}/frame?stage=${encodeURIComponent(JSON.stringify(stage))}"></iframe></div><div class="room"></div><div class="chat">Chat</div>
<script>
const BOT = ${JSON.stringify(bot)}, player = document.getElementById('player'), frame = document.querySelector('iframe');
window.got = []; window.heights = []; window.measured = null;
function shape() {
    if (${old ? 'true' : 'false'}) return;
    const p = player.getBoundingClientRect(), f = frame.getBoundingClientRect();
    frame.contentWindow.postMessage({ type: 'ov-bot-video', robot_id: 'rbt_x', width: 1280, height: 720, rect: { x: p.left - f.left, y: p.top - f.top, w: p.width, h: p.height } }, BOT);
}
frame.addEventListener('load', shape); new ResizeObserver(shape).observe(frame);
addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow || !e.data) return;
    if (e.data.test === 'measured') { measured = e.data; return; }
    if (e.origin !== BOT || e.data.robot_id !== 'rbt_x') return;
    if (e.data.type === 'ov-bot-keys') {
        got.push(e.data.keys); heights.push(e.data.height);
        const h = Number(e.data.height);
        document.documentElement.style.setProperty('--strip', (Number.isFinite(h) && h > 0 ? Math.max(120, Math.min(320, Math.round(h))) : ${STRIP}) + 'px');
        if (${strip ? 'true' : 'false'}) player.classList.toggle('keys', e.data.keys === true);
    }
});
window.toFrame = (m) => frame.contentWindow.postMessage(m, BOT);
</script></body></html>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serve = (fn) => new Promise((ok) => { const s = http.createServer(fn); s.listen(0, '127.0.0.1', () => ok(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;

(async () => {
    let allowed = ''; let bot = '';
    // Bot's side: the frame and the panel's own files.
    const botServer = await serve((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/frame') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(framePage(allowed)); }
        const file = path.join(__dirname, '..', 'public', u.pathname.replace(/^\/panel\//, ''));
        if (!u.pathname.startsWith('/panel/') || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    bot = at(botServer);
    // Two pages that frame it: one allowed (Live), one not.
    const pages = (req, res) => {
        const u = new URL(req.url, 'http://x');
        const stage = JSON.parse(u.searchParams.get('stage'));
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(parentPage({ bot, stage, strip: u.searchParams.get('strip') === '1', old: u.searchParams.get('old') === '1' }));
    };
    const live = await serve(pages); const other = await serve(pages);
    allowed = `${at(live)} https://openvibe.live`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-keys-strip-'));
    const browser = await h.launch({ tmpDir: tmp });
    const open = async (origin, { width = 390, height = 844, stage = stageOf(SHOW_KEYS), strip = true, old = false, scheme = 'dark' } = {}) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.goto(`${origin}/?strip=${strip ? 1 : 0}&old=${old ? 1 : 0}&stage=${encodeURIComponent(JSON.stringify(stage))}`, { maxMs: 8000 });
        const got = async () => JSON.parse(await p.evaluate('JSON.stringify(got)'));
        const stripH = async () => parseFloat(await p.evaluate('getComputedStyle(document.documentElement).getPropertyValue("--strip")')) || 0;
        const stageTo = (s) => p.evaluate(`toFrame(${JSON.stringify({ test: 'stage', stage: s })})`);
        const measure = async () => {
            await p.evaluate('measured = null; toFrame({ test: "measure" })');
            let m = null;
            await h.eventually(async () => { m = JSON.parse(await p.evaluate('JSON.stringify(measured)')); assert.ok(m); }, { timeout: 3000 });
            const pic = JSON.parse(await p.evaluate('JSON.stringify(document.getElementById("player").getBoundingClientRect())'));
            const f = JSON.parse(await p.evaluate('JSON.stringify(document.querySelector("iframe").getBoundingClientRect())'));
            return { ...m, pic, frame: f, sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth') };
        };
        const shot = async (name) => {
            if (!process.env.OV_SHOTS) return;
            const r = await p.send('Page.captureScreenshot', { format: 'png' });
            fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
            fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
        };
        return { p, got, stripH, stageTo, measure, shot };
    };
    // #962's place over a stream: max(14% + 6px, safe + 6px) above the frame's foot (no ov-bot-safe here: 14% + 6px).
    const place962 = (m) => Math.abs((m.h - (m.pad.y + m.pad.h)) - (0.14 * m.h + 6)) <= 1;
    // Every key inside the strip under the picture, none over it, each a thumb's size.
    const inStrip = (m, room) => {
        assert.ok(m.room, `the pad takes the strip: ${JSON.stringify(m)}`);
        assert.ok(m.keys.length >= 6, `the keys are drawn: ${JSON.stringify(m.keys)}`);
        for (const k of m.keys) {
            assert.ok(m.frame.y + k.y >= m.pic.bottom, `${k.name} is in the strip, not over the picture (it ends at ${m.pic.bottom}): ${JSON.stringify(k)}`);
            assert.ok(m.frame.y + k.y + k.h <= m.pic.bottom + room && k.x >= 0 && k.x + k.w <= m.frame.width, `${k.name} is inside the strip: ${JSON.stringify(k)}`);
            assert.ok(k.w >= 44 && k.h >= 44, `${k.name} takes a thumb: ${JSON.stringify(k)}`);
        }
        assert.ok(Math.abs(m.h - (m.pad.y + m.pad.h) - 8) <= 1, `8 px from the strip's foot: ${JSON.stringify(m.pad)} in ${m.h}`);
        assert.ok(!m.sideways, 'no sideways scroll');
    };
    try {
        // ── A phone, a page that gives the strip ──
        const phone = await open(at(live));
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true]), { timeout: 5000 });
        let m;
        await h.eventually(async () => { m = await phone.measure(); assert.ok(m.room, `the pad takes the strip: ${JSON.stringify(m)}`); }, { timeout: 3000 });
        const room = await phone.stripH();
        const heights = JSON.parse(await phone.p.evaluate('JSON.stringify(heights)'));
        assert.ok(heights[0] >= 120 && heights[0] <= 320, `the page is told how high the keys stand: ${heights}`);
        assert.ok(Math.abs(m.frame.height - (m.pic.height + room)) <= 1, `the frame runs on into the strip: ${JSON.stringify(m.frame)}`);
        inStrip(m, room);
        await phone.shot('frame-390-dark-strip');
        // The same state again (a new frame of the same game, the picture's rect again): nothing more is said, and the
        // keys, drawn again for the strip's height (the directions as a cross, no longer a row), still stand in it.
        await phone.stageTo(stageOf(SHOW_KEYS));
        await phone.p.evaluate('shape()');
        await sleep(300);
        assert.deepStrictEqual(await phone.got(), [true], 'said once');
        inStrip(await phone.measure(), room);
        // A press the game refuses: its line shows above the keys, and no key moves from under the thumb.
        const before = await phone.measure();
        await phone.p.evaluate('toFrame({ test: "refuse" })');
        let lined;
        await h.eventually(async () => { lined = await phone.measure(); assert.ok(lined.line, 'the line shows'); }, { timeout: 3000 });
        inStrip(lined, room);
        for (const [i, k] of lined.keys.entries()) assert.ok(Math.abs(k.y - before.keys[i].y) <= 1 && Math.abs(k.x - before.keys[i].x) <= 1, `${k.name} stays put: ${JSON.stringify(before.keys[i])} → ${JSON.stringify(k)}`);
        // The viewer leaves: said once that the keys went, and the page folds the strip.
        await phone.stageTo(stageOf(SHOW_KEYS, { playing: false }));
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true, false]), { timeout: 3000 });
        await phone.stageTo(stageOf(SHOW_KEYS, { playing: false }));
        await phone.stageTo(stageOf(SHOW_KEYS));
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true, false, true]), { timeout: 3000 });
        // The game changes to one played by taps, with no keys; then it stops.
        await phone.stageTo(stageOf(TAPS));
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true, false, true, false]), { timeout: 3000 });
        await phone.stageTo(stageOf(SHOW_KEYS));
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true, false, true, false, true]), { timeout: 3000 });
        await phone.stageTo({ type: 'stage', you: 'usr_x', elements: [], game: null });
        await h.eventually(async () => assert.deepStrictEqual(await phone.got(), [true, false, true, false, true, false]), { timeout: 3000 });
        await sleep(200);
        assert.strictEqual((await phone.got()).length, 6, 'nothing more after it stopped');

        // A narrow phone (320 px): A and B wrap onto a row of their own, taller than Live's 190 px; told so, the strip fits them.
        const narrow = await open(at(live), { width: 320, height: 568 });
        await h.eventually(async () => assert.deepStrictEqual(await narrow.got(), [true]), { timeout: 5000 });
        await h.eventually(async () => inStrip(await narrow.measure(), await narrow.stripH()), { timeout: 3000 });
        await narrow.stageTo(stageOf(SHOW_KEYS));   // the measure after it is answered after this frame is drawn (messages keep their order)
        inStrip(await narrow.measure(), await narrow.stripH());
        await narrow.shot('frame-320-dark-strip');
        // One button (Map) fits as it always did: its pad keeps its own layout, not the compact one.
        assert.ok(!(await narrow.measure()).tight, 'one button keeps the pad as it was');

        // six-buttons-at-cap: a narrow phone, six allowed buttons with long labels. The keys fit the strip Live can give
        // (at most 320 px): the page is told a height within it, every key stands in it, a thumb's size, the labels whole.
        const six = await open(at(live), { width: 320, height: 568, stage: stageOf(SIX_BUTTONS) });
        await h.eventually(async () => assert.deepStrictEqual(await six.got(), [true]), { timeout: 5000 });
        const sixHeights = JSON.parse(await six.p.evaluate('JSON.stringify(heights)'));
        assert.ok(sixHeights[0] > 0 && sixHeights[0] <= 320, `the keys ask for a strip Live can give (≤ 320 px): ${sixHeights}`);
        let sm;
        await h.eventually(async () => { sm = await six.measure(); inStrip(sm, await six.stripH()); }, { timeout: 3000 });
        assert.strictEqual(sm.keys.length, 12, `four directions, A, B and six buttons: ${JSON.stringify(sm.keys.map((k) => k.name))}`);
        for (let i = 1; i <= 6; i++) assert.ok(sm.keys.some((k) => k.name === `Power boost ${i}`), `Power boost ${i} is drawn`);
        for (const k of sm.keys) assert.ok(!k.cut, `${k.name} shows its label whole: ${JSON.stringify(k)}`);
        // Drawn again (a new frame of the same game, the picture's rect again): still in the strip, nothing more said.
        await six.stageTo(stageOf(SIX_BUTTONS));
        await six.p.evaluate('shape()');
        inStrip(await six.measure(), await six.stripH());
        assert.deepStrictEqual(await six.got(), [true], 'said once');
        await six.shot('frame-320-dark-strip-six-buttons');

        const light = await open(at(live), { scheme: 'light' });
        await h.eventually(async () => assert.ok((await light.measure()).room), { timeout: 5000 });
        await light.shot('frame-390-light-strip');

        // ── A game without keys: no message, no change ──
        const taps = await open(at(live), { stage: stageOf(TAPS) });
        await sleep(600);
        assert.deepStrictEqual(await taps.got(), [], 'a game without keys says nothing');
        const tm = await taps.measure();
        assert.ok(!tm.room && Math.abs(tm.frame.height - tm.pic.height) <= 1, 'and the frame stays the picture');

        // ── A page not allowed to frame the panel hears nothing ──
        const stranger = await open(at(other));
        await sleep(600);
        assert.deepStrictEqual(await stranger.got(), [], 'another site is never told');

        // ── An old page that answers nothing: the keys stand where #962 puts them ──
        const old = await open(at(live), { strip: false, old: true });
        await h.eventually(async () => assert.deepStrictEqual(await old.got(), [true]), { timeout: 5000 });
        const om = await old.measure();
        assert.ok(!om.room && place962(om), `as in #962: ${JSON.stringify(om.pad)} in ${om.h}`);
        assert.ok(!om.sideways, 'no sideways scroll');
        await old.shot('frame-390-dark-old-page');
        // A page that says where the picture is but gives no strip (a computer, a phone on its side): as in #962 too.
        const desk = await open(at(live), { width: 1280, height: 900, strip: false });
        await h.eventually(async () => assert.deepStrictEqual(await desk.got(), [true]), { timeout: 5000 });
        const dm = await desk.measure();
        assert.ok(!dm.room && place962(dm), `a computer, as in #962: ${JSON.stringify(dm.pad)} in ${dm.h}`);
        await desk.shot('frame-1280-dark-no-strip');
        console.log('stage-keys-strip-chrome: the page is told once per change, only where allowed; the keys stand in its strip, or where #962 puts them');
    } finally { await browser.close(); for (const s of [botServer, live, other]) s.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
