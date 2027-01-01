'use strict';
/**
 * A stage game's keys, drawn for the viewer (12-31, the owner: "how can we add controllable keys … like arrow keys for
 * users to interact with the stream"; nobody knew that Space is A). In Chrome, on the play page's shape (/stage/play
 * opens the embed over the game's backdrop):
 *   - a phone (390 px, touch): a direction pad and A and B with the game's names, 48 px each, under the picture, inside
 *     the screen; two fingers at once (hold Right, press A), a lifted finger lets its own key go, pointercancel the rest;
 *   - a computer (1280 px, mouse): the same keys small, "A Harvest" with Space beside it; a mouse press is lit and never
 *     takes the focus; the keyboard lights the key it presses; a refused press is unlit and said once in the pad's line;
 *   - each press reaches the game once; a game played by taps on the picture, with no keys, draws none.
 * OV_SHOTS=<dir> keeps a picture of each width, dark and light.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { stageGlyphs } = require('../server/web/render');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-keys-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const page = () => `<!doctype html><html class="embed-page" data-ov-motion="off"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/panel/panel.css"></head>
<body class="embed-page"><main id="panel" class="bot-surface" tabindex="0" data-robot-id="rbt_x" data-stage><div class="bot-overlay" data-bot-overlay></div>${stageGlyphs()}</main>
<script src="/panel/stage-art.js"></script><script src="/panel/stage-view.js"></script></body></html>`;
const SHOW_KEYS = { tap: false, aim: false, keys: ['up', 'down', 'left', 'right', 'a', 'b'], a: 'Harvest', b: 'Water', buttons: [{ key: 'map', label: 'Map' }, { key: 'inventory', label: 'Inventory' }, { key: 'exit', label: 'Leave room' }] };
const frameOf = (input) => ({ type: 'stage', you: 'usr_x', elements: [], game: { element: 'g1', name: 'Show keys', join: 'Play', picker: 'none', can_play: true, running: true, playing: true,
    tick_hz: 10, n: 0, input, controls: { bar: 'bottom' }, view: { sprites: [] } } });
// Bot's side, in the page: every message kept; a key's answer comes a moment later, refused while window.refuse says why.
const CONNECT = `window.sent = []; window.refuse = '';
OVStage.connect((m) => { sent.push(m); setTimeout(() => OVStage.onFrame({ type: 'stage_result', id: m.id, ok: !refuse, ...(refuse ? { error: refuse } : {}) }), 20); return true; });`;
const KEYS = `JSON.stringify([...document.querySelectorAll('.stage-pad-key')].map((b) => { const r = b.getBoundingClientRect();
    return { name: b.getAttribute('aria-label'), k: b.getAttribute('data-k'), text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed'), lit: b.classList.contains('is-down'),
        glyph: !!b.querySelector('svg use[href^="#ovs-g-"]'), x: r.left, y: r.top, w: r.width, h: r.height }; }))`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page()); }
        const file = path.join(__dirname, '..', 'public', u.pathname.replace(/^\/panel\//, ''));
        if (!u.pathname.startsWith('/panel/') || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-keys-'));
    const browser = await h.launch({ tmpDir: tmp });
    const open = async (width, height, { input = SHOW_KEYS, scheme = 'dark' } = {}) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.goto(`http://127.0.0.1:${server.address().port}/?backdrop=1&aspect=16:9`, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!window.OVStage')), { timeout: 8000, every: 50 });
        await p.evaluate(`${CONNECT} OVStage.onFrame(${JSON.stringify(frameOf(input))})`);
        await sleep(150);
        const keys = async () => JSON.parse(await p.evaluate(KEYS));
        const key = async (name) => (await keys()).find((k) => k.name === name);
        const sent = async () => JSON.parse(await p.evaluate('JSON.stringify(sent.filter((m) => m.input && m.input.type === "key").map((m) => m.input.key + (m.input.down ? ":down" : ":up")))'));
        const shot = async (name) => {
            if (!process.env.OV_SHOTS) return;
            const r = await p.send('Page.captureScreenshot', { format: 'png' });
            fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
            fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
        };
        return { p, keys, key, sent, shot };
    };
    const mid = (k) => ({ x: Math.round(k.x + k.w / 2), y: Math.round(k.y + k.h / 2) });
    const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    try {
        // ── A phone ──
        const phone = await open(390, 844);
        const pk = await phone.keys();
        const names = pk.map((k) => k.name);
        for (const n of ['Up', 'Down', 'Left', 'Right', 'A: Harvest', 'B: Water', 'Map', 'Inventory', 'Leave room']) assert.ok(names.includes(n), `a phone draws ${n}: ${names}`);
        assert.strictEqual(names.length, 9, `nothing twice: ${names}`);
        assert.ok(pk.every((k) => k.w >= 48 && k.h >= 48), `48 px each on a phone: ${JSON.stringify(pk)}`);
        assert.ok(pk.every((k) => k.x >= 0 && k.x + k.w <= 390 && k.y + k.h <= 844), `every key inside the screen: ${JSON.stringify(pk)}`);
        assert.ok(await phone.p.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
        for (let i = 0; i < pk.length; i++) for (let j = i + 1; j < pk.length; j++) assert.ok(!overlap(pk[i], pk[j]), `${pk[i].name} and ${pk[j].name} do not overlap`);
        const picture = JSON.parse(await phone.p.evaluate('JSON.stringify(document.querySelector(".stage-hit").getBoundingClientRect())'));
        assert.ok(pk.every((k) => k.y >= picture.bottom), `under the picture (it ends at ${picture.bottom}): ${JSON.stringify(pk)}`);
        const you = JSON.parse(await phone.p.evaluate('JSON.stringify(document.querySelector(".stage-me").getBoundingClientRect())'));
        assert.ok(pk.every((k) => !overlap(k, { x: you.left, y: you.top, w: you.width, h: you.height })), 'your chip stays clear of the keys');
        const left = pk.find((k) => k.k === 'left'); const a = pk.find((k) => k.k === 'a');
        assert.ok(left.x < 195 && a.x > 195, 'the directions under the left thumb, A under the right');
        assert.ok(pk.filter((k) => ['up', 'down', 'left', 'right'].includes(k.k)).every((k) => k.glyph && k.text === ''), 'Shared\'s arrows, no typed arrow characters');
        assert.ok(/A\s*Harvest/.test(a.text), `A says its name: ${a.text}`);
        await phone.shot('390-dark');

        // Two fingers at once: hold Right, press A; lift A; Right is still held until the touch is cancelled.
        const right = pk.find((k) => k.k === 'right');
        const touch = (type, points) => phone.p.send('Input.dispatchTouchEvent', { type, touchPoints: points });
        const R = { ...mid(right), id: 1 }; const A = { ...mid(a), id: 2 };
        await touch('touchStart', [R]);
        await touch('touchStart', [R, A]);
        await h.eventually(async () => assert.deepStrictEqual(await phone.sent(), ['right:down', 'a:down']), { timeout: 3000 });
        assert.deepStrictEqual([(await phone.key('Right')).pressed, (await phone.key('A: Harvest')).pressed], ['true', 'true'], 'both lit while held');
        await phone.shot('390-dark-held');
        await touch('touchEnd', [A]);   // CDP: the points a touchEnd names are the ones lifted
        await h.eventually(async () => assert.deepStrictEqual(await phone.sent(), ['right:down', 'a:down', 'a:up']), { timeout: 3000 });
        assert.deepStrictEqual([(await phone.key('Right')).lit, (await phone.key('A: Harvest')).lit], [true, false], 'the lifted finger let its own key go');
        await touch('touchCancel', []);
        await h.eventually(async () => assert.deepStrictEqual(await phone.sent(), ['right:down', 'a:down', 'a:up', 'right:up']), { timeout: 3000 });
        assert.strictEqual((await phone.key('Right')).pressed, 'false', 'pointercancel lets go');
        // Leaving the page lets a held key go too.
        const up = pk.find((k) => k.k === 'up');
        await touch('touchStart', [{ ...mid(up), id: 3 }]);
        await h.eventually(async () => assert.strictEqual((await phone.sent()).slice(-1)[0], 'up:down'), { timeout: 3000 });
        await phone.p.evaluate('dispatchEvent(new Event("pagehide"))');
        assert.strictEqual((await phone.sent()).slice(-1)[0], 'up:up', 'leaving the page lets go');
        await touch('touchEnd', []);
        assert.strictEqual((await phone.sent()).filter((s) => s === 'up:up').length, 1, 'and the finger lifted later sends nothing more');

        const phoneLight = await open(390, 844, { scheme: 'light' });
        await phoneLight.shot('390-light');

        // ── A computer ──
        const desk = await open(1280, 720);
        const dk = await desk.keys();
        assert.deepStrictEqual(dk.map((k) => k.name), ['Up', 'Down', 'Left', 'Right', 'A: Harvest', 'B: Water', 'Map', 'Inventory', 'Leave room'], 'every key the game takes, once');
        assert.ok(dk.every((k) => k.w >= 44 && k.h >= 44 && k.h < 48), `small, 44 px: ${JSON.stringify(dk)}`);
        const da = dk.find((k) => k.k === 'a');
        assert.ok(/^A\s*Harvest\s*Space$/.test(da.text), `the label on the key, with the key that presses it: "${da.text}"`);
        await desk.shot('1280-dark');

        // The mouse: lit while held, one press and one release, and the focus stays where it was.
        const focus = () => desk.p.evaluate('document.activeElement && (document.activeElement.id || document.activeElement.tagName)');
        await desk.p.evaluate('document.querySelector("#panel").focus()');
        const at = mid(da);
        await desk.p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
        await desk.p.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
        await h.eventually(async () => assert.deepStrictEqual(await desk.sent(), ['a:down']), { timeout: 3000 });
        assert.deepStrictEqual([(await desk.key('A: Harvest')).lit, (await desk.key('A: Harvest')).pressed], [true, 'true'], 'lit while the mouse holds it');
        assert.strictEqual(await focus(), 'panel', 'the key never takes the focus');
        await desk.p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
        await h.eventually(async () => assert.deepStrictEqual(await desk.sent(), ['a:down', 'a:up']), { timeout: 3000 });
        assert.strictEqual((await desk.key('A: Harvest')).lit, false);

        // The keyboard lights the key it presses, and the press reaches the game once.
        const kb = (type) => desk.p.send('Input.dispatchKeyEvent', { type, key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
        await kb('rawKeyDown');
        await h.eventually(async () => assert.strictEqual((await desk.key('Left')).pressed, 'true'), { timeout: 3000 });
        await kb('keyUp');
        await h.eventually(async () => assert.strictEqual((await desk.key('Left')).pressed, 'false'), { timeout: 3000 });
        assert.deepStrictEqual(await desk.sent(), ['a:down', 'a:up', 'left:down', 'left:up'], 'one press, one release, nothing twice');

        // Two hold the same key: the game hears the first press and the last release, whichever lets go first.
        const drawn = mid(dk.find((k) => k.k === 'left')), lit = async () => (await desk.key('Left')).pressed;
        const mouse = (type) => desk.p.send('Input.dispatchMouseEvent', { type, ...drawn, button: 'left', clickCount: 1 });
        const since = (await desk.sent()).length, heard = async () => (await desk.sent()).slice(since);
        await kb('rawKeyDown'); await mouse('mousePressed'); await mouse('mouseReleased');
        await sleep(100);
        assert.deepStrictEqual([await heard(), await lit()], [['left:down'], 'true'], 'the mouse let go, the arrow is still held');
        await kb('keyUp');
        await h.eventually(async () => assert.deepStrictEqual([await heard(), await lit()], [['left:down', 'left:up'], 'false']), { timeout: 3000 });
        await mouse('mousePressed'); await kb('rawKeyDown'); await kb('keyUp');
        await sleep(100);
        assert.deepStrictEqual([(await heard()).slice(2), await lit()], [['left:down'], 'true'], 'the arrow let go, the mouse still holds it');
        await mouse('mouseReleased');
        await h.eventually(async () => assert.deepStrictEqual([(await heard()).slice(2), await lit()], [['left:down', 'left:up'], 'false']), { timeout: 3000 });

        // A refused press: not lit as if it worked, and said once in the pad's own line.
        await desk.p.evaluate(`refuse = 'Too fast: wait a moment.'`);
        const db = mid(dk.find((k) => k.k === 'b'));
        const refusedPress = async (n) => {
            await desk.p.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...db, button: 'left', clickCount: 1 });
            await h.eventually(async () => assert.strictEqual((await desk.sent()).filter((s) => s === 'b:down').length, n), { timeout: 3000 });
            await h.eventually(async () => assert.deepStrictEqual([(await desk.key('B: Water')).pressed, (await desk.key('B: Water')).lit], ['false', false]), { timeout: 3000 });
            await desk.p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...db, button: 'left', clickCount: 1 });
        };
        await refusedPress(1);
        // The same refusal again changes nothing in the line, so a screen reader hears it once.
        await desk.p.evaluate('window.lineChanges = 0; new MutationObserver((l) => { lineChanges += l.length; }).observe(document.querySelector(".stage-pad-line"), { subtree: true, childList: true, characterData: true })');
        await refusedPress(2);
        await sleep(100);
        assert.strictEqual(await desk.p.evaluate('lineChanges'), 0, 'said once');
        assert.ok(!(await desk.sent()).includes('b:up'), 'a press the game never had sends no release');
        const line = JSON.parse(await desk.p.evaluate('JSON.stringify([...document.querySelectorAll(".stage-pad-line")].filter((n) => !n.hidden).map((n) => [n.textContent, n.getAttribute("role")]))'));
        assert.deepStrictEqual(line, [['Too fast: wait a moment.', 'status']], 'in the pad\'s own line');
        assert.ok(!(await desk.p.evaluate('!!document.querySelector(".stage-toast")')), 'not a toast as well');
        const clear = JSON.parse(await desk.p.evaluate('JSON.stringify([document.querySelector(".stage-bar").getBoundingClientRect().bottom, document.querySelector(".stage-pad-line > span").getBoundingClientRect().top])'));
        assert.ok(clear[0] <= clear[1], `the bar keeps above the line: ${clear}`);
        await desk.shot('1280-dark-refused');

        const deskLight = await open(1280, 720, { scheme: 'light' });
        await deskLight.shot('1280-light');

        // ── A game played by taps on the picture, with no keys: no pad on either screen ──
        for (const w of [390, 1280]) {
            const taps = await open(w, w < 700 ? 844 : 720, { input: { tap: true, aim: false, keys: [] } });
            assert.deepStrictEqual(await taps.keys(), [], `no keys drawn at ${w} px`);
            assert.ok(!(await taps.p.evaluate('!!document.querySelector(".stage-pad")')), 'no pad at all');
        }
        console.log('stage-keys-chrome: the keys a game takes, under the thumbs on a phone and named on a computer; two at once, let go, lit, refused once');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
