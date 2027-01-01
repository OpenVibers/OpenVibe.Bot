'use strict';
/**
 * A stage game's hint on joining (12-31, seen live at 390 px after #962: "Arrow keys or WASD steer. A harvests, B
 * waters." lay over the page's Drive button, and on a phone it spoke of a keyboard nobody has).
 *   - meta.tap_touch is checked with the rest of a game's meta: optional, words only, 120 characters at most;
 *   - in Chrome, at 390 px (touch) and 1280 px (mouse), dark and light, the bar at the top or the bottom: the toast's box
 *     meets no button's box (the bar's chips, your card, the keys, the page's Drive and panel buttons), stays inside the
 *     screen and wraps there; a phone gets the touch words (or "Use the keys below." when the game says none), a
 *     computer the keyboard ones;
 *   - late-moves-card: your card placed by the owner at the top (controls.you) that comes in while the hint is up (a
 *     stage_view with your first move) pushes the hint below it, and so does one already there when the hint shows.
 * OV_SHOTS=<dir> keeps a picture of each.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { metaOf } = require('../server/stage/games');

// ── The game's meta: tap_touch beside tap ──
assert.strictEqual(metaOf({ tap: 'Arrow keys steer', tap_touch: '  Tap the arrows to steer.  ' }).tap_touch, 'Tap the arrows to steer.', 'kept, trimmed');
assert.strictEqual(metaOf({ tap_touch: 'x'.repeat(200) }).tap_touch.length, 120, 'at most 120 characters');
assert.ok(!('tap_touch' in metaOf({ tap: 'Tap to move' })), 'optional: left out when the game says none');
assert.ok(!('tap_touch' in metaOf({ tap_touch: 42 })) && !('tap_touch' in metaOf({ tap_touch: '   ' })), 'words only');
assert.strictEqual(metaOf({ tap: 'Tap to move', tap_touch: 'Tap' }).tap, 'Tap to move', 'tap stays as it was');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-hint-chrome: meta checked; browser part skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const { stageGlyphs } = require('../server/web/render');
// The page's own controls at the top right, as render.js draws them over a stage: Drive, then the way to the panel.
const page = () => `<!doctype html><html class="embed-page" data-ov-motion="off"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/panel/panel.css"></head>
<body class="embed-page"><main id="panel" class="bot-surface" tabindex="0" data-robot-id="rbt_x" data-stage><div class="bot-overlay" data-bot-overlay><div class="bot-actions">
<button type="button" class="bot-drive bot-control" data-drive data-bot-hit><span>Drive</span></button><button type="button" class="bot-more bot-control" data-bot-more data-bot-hit aria-label="Open the full panel under the video">P</button></div></div>${stageGlyphs()}</main>
<script src="/panel/stage-art.js"></script><script src="/panel/stage-view.js"></script></body></html>`;
const KEYBOARD = 'Arrow keys or WASD steer. A harvests, B waters.';
const SHOW_KEYS = { tap: false, aim: false, keys: ['up', 'down', 'left', 'right', 'a', 'b'], a: 'Harvest', b: 'Water', buttons: [{ key: 'map', label: 'Map' }, { key: 'inventory', label: 'Inventory' }, { key: 'exit', label: 'Leave room' }] };
const frameOf = ({ bar, touchWords, you }) => ({ type: 'stage', you: 'usr_x', elements: [], game: { element: 'g1', name: 'Show keys', join: 'Play', picker: 'none', can_play: true, running: true, playing: false,
    tap: KEYBOARD, ...(touchWords ? { tap_touch: touchWords } : {}), tick_hz: 10, n: 0, input: SHOW_KEYS, controls: { bar, ...(you ? { you } : {}) }, view: { sprites: [] } } });
const CONNECT = `window.sent = [];
OVStage.connect((m) => { sent.push(m); setTimeout(() => OVStage.onFrame({ type: 'stage_result', id: m.id, ok: true }), 20); return true; });`;
// Every box a viewer presses, drawn now: the page's controls and the stage's own.
const BOXES = `JSON.stringify([...document.querySelectorAll('button, .stage-chip, .stage-me, .stage-you, .stage-pad-key, .bot-control')]
    .filter((n) => n.getClientRects().length && !n.closest('[hidden]')).map((n) => { const r = n.getBoundingClientRect();
        return { name: n.getAttribute('aria-label') || n.textContent.trim().slice(0, 20), x: r.left, y: r.top, w: r.width, h: r.height }; }).filter((b) => b.w && b.h))`;
const TOAST = `(() => { const t = document.querySelector('.stage-toast'); if (!t) return 'null'; const r = t.getBoundingClientRect(); const cs = getComputedStyle(t);
    return JSON.stringify({ text: t.textContent, x: r.left, y: r.top, w: r.width, h: r.height, bg: cs.backgroundColor, color: cs.color }); })()`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-hint-'));
    const browser = await h.launch({ tmpDir: tmp });
    /** Open the play page, press Play, and read the hint as it shows. */
    const join = async (width, height, { scheme = 'dark', bar = 'bottom', touchWords = '', you = null, before = null, late = null, tag = '' } = {}) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.goto(`http://127.0.0.1:${server.address().port}/?backdrop=1&aspect=16:9`, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!window.OVStage')), { timeout: 8000, every: 50 });
        await p.evaluate(`${CONNECT} OVStage.onFrame(${JSON.stringify(frameOf({ bar, touchWords, you }))})`);
        // Your numbers and moves sent before you joined: the card is drawn with the chrome, before the hint shows.
        if (before) await p.evaluate(`OVStage.onFrame(${JSON.stringify({ type: 'stage_view', view: { sprites: [] }, you: before })})`);
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".stage-bar .stage-chip.is-primary")')), { timeout: 3000 });
        await p.evaluate('document.querySelector(".stage-bar .stage-chip.is-primary").click()');
        await h.eventually(async () => assert.notStrictEqual(await p.evaluate(TOAST), 'null'), { timeout: 3000 });
        // Your card comes in while the hint is up: the game's next view offers you a move.
        if (late) {
            await p.evaluate(`OVStage.onFrame(${JSON.stringify({ type: 'stage_view', view: { sprites: [] }, you: late })})`);
            await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".stage-you-moves")')), { timeout: 3000 });
            assert.notStrictEqual(await p.evaluate(TOAST), 'null', 'the hint is still up when the card comes');
        }
        await sleep(100);
        const toast = JSON.parse(await p.evaluate(TOAST));
        const boxes = JSON.parse(await p.evaluate(BOXES));
        const name = `hint-${width}-${scheme}-bar-${bar}${touchWords ? '-own-words' : ''}${tag ? `-${tag}` : ''}`;
        if (process.env.OV_SHOTS) {
            const r = await p.send('Page.captureScreenshot', { format: 'png' });
            fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
            fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
        }
        return { p, toast, boxes, name };
    };
    const clear = ({ toast, boxes, name }, width) => {
        assert.ok(boxes.some((b) => b.name === 'Drive') && boxes.some((b) => b.name === 'A: Harvest'), `${name}: the page's Drive and the keys are drawn: ${boxes.map((b) => b.name)}`);
        const met = boxes.filter((b) => overlap(toast, b));
        assert.deepStrictEqual(met.map((b) => b.name), [], `${name}: the hint ${JSON.stringify(toast)} meets no button`);
        assert.ok(toast.x >= 0 && toast.x + toast.w <= width, `${name}: inside the screen: ${JSON.stringify(toast)}`);
    };
    try {
        const themes = {};
        for (const scheme of ['dark', 'light']) {
            for (const bar of ['bottom', 'top']) {
                // A phone: touch words, never the keyboard's.
                const phone = await join(390, 844, { scheme, bar });
                clear(phone, 390);
                assert.strictEqual(phone.toast.text, 'Use the keys below.', `${phone.name}: a phone is not told about a keyboard`);
                assert.ok(await phone.p.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
                themes[scheme] = phone.toast;
                // A computer: the game's keyboard words.
                const desk = await join(1280, 720, { scheme, bar });
                clear(desk, 1280);
                assert.strictEqual(desk.toast.text, KEYBOARD, `${desk.name}: the keyboard words on a computer`);
            }
        }
        assert.notStrictEqual(themes.dark.bg, themes.light.bg, `the theme's own surface: ${themes.dark.bg} / ${themes.light.bg}`);
        assert.notStrictEqual(themes.dark.color, themes.light.color, 'and its own text colour');

        // A game that says its touch words gets them on a phone, wrapped inside the screen; a computer keeps the keyboard's.
        const own = 'Hold an arrow to steer your farmer across the field, tap A to harvest a ripe crop and B to water the dry ones.';
        const phone = await join(390, 844, { touchWords: own });
        clear(phone, 390);
        assert.strictEqual(phone.toast.text, own, 'the game\'s own touch words');
        assert.ok(phone.toast.h > 30, `long words wrap onto more lines: ${JSON.stringify(phone.toast)}`);
        const desk = await join(1280, 720, { touchWords: own });
        assert.strictEqual(desk.toast.text, KEYBOARD, 'a computer keeps the keyboard words');

        // late-moves-card: the owner put your card at the top middle, where the hint starts.
        const MOVES = { hud: {}, actions: [{ name: 'wave', label: 'Wave' }] };
        for (const [tag, opts] of [['late-moves-card', { late: MOVES }], ['moves-card-first', { before: MOVES }]]) {
            const at = await join(1280, 720, { bar: 'bottom', you: { x: 0.5, y: 0.04 }, tag, ...opts });
            const card = at.boxes.find((b) => b.name === 'Your moves');
            assert.ok(card, `${at.name}: your moves are drawn: ${at.boxes.map((b) => b.name)}`);
            clear(at, 1280);
            assert.ok(at.toast.y >= card.y + card.h, `${at.name}: the hint ${JSON.stringify(at.toast)} stands below your card ${JSON.stringify(card)}`);
        }
        console.log('stage-hint-chrome: the join hint keeps clear of every button at 390 and 1280, dark and light, and says touch words on a phone');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
