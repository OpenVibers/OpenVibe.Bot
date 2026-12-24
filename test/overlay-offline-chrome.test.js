'use strict';
/**
 * A robot that is offline never covers the picture (12-24, the owner on a channel at 390 px: the robot said "Device
 * offline", and its two pads and the arrow buttons still lay over the stream under the player's "Tap for sound").
 *
 * In Chrome, the real overlay page (the Adeept mecanum: a stick, its slide buttons, a look pad, Drive and Panel) in a
 * frame over a stand-in for Live's player: its "Tap for sound" pill at the top left (Live's own style), a
 * picture-in-picture button at the top right, its bar at the foot, and the frame clipped to the boxes the overlay
 * reports, as Live clips it. The robot's socket is a stand-in, and the frame's clock is moved on instead of waited for.
 *   - offline: no pad or button is drawn; "Robot offline" shows clear of the player's controls, then fades; the frame
 *     then reports no box inside itself, so every press reaches the picture;
 *   - online: everything appears without a reload, clear of the player's corners and bar, at 390 and 1280 px;
 *   - a drop of 9 s keeps the controls; past 10 s they go and "Robot offline" is said once; back, they return;
 *   - a socket that closes (a Bot deploy) is a drop too;
 *   - over a stage game (the frame reaches under the bar and the page says how tall the bar is) the pads stay above it.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { loadProfiles } = require('../server/profiles');
const { renderPanel } = require('../server/web/render');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('overlay-offline-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const profile = loadProfiles().get('adeept.adr036.mecanum');
const robot = { id: 'rob_off', name: 'Adeept', profile_id: profile.id };
// The frame's own clock, moved on by the test, and the robot's socket.
const FRAME_HEAD = `<script>
(() => {
  const st = window.setTimeout.bind(window), ct = window.clearTimeout.bind(window), live = new Map();
  let skew = 0, seq = 0;
  const now = () => performance.now() + skew;
  window.setTimeout = (fn, ms, ...a) => { const id = ++seq; const wait = Number(ms) || 0;
    live.set(id, { due: now() + wait, fn, a, real: st(() => { live.delete(id); fn(...a); }, wait) }); return id; };
  window.clearTimeout = (id) => { const t = live.get(id); if (t) { ct(t.real); live.delete(id); } };
  window.__advance = (ms) => { skew += ms; for (;;) {
    const next = [...live.entries()].filter(([, t]) => t.due <= now()).sort((x, y) => x[1].due - y[1].due)[0];
    if (!next) break; ct(next[1].real); live.delete(next[0]); next[1].fn(...next[1].a); } };
})();
window.__online = false; window.__sockets = []; window.__loads = (window.__loads || 0) + 1;
window.WebSocket = class { constructor(u) { this.url = u; this.readyState = 0; window.__sockets.push(this);
    setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 5); }
  send(t) { const m = JSON.parse(t); if (m.type === 'join') setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ type: 'joined', role: 'watcher', allowed_commands: [], state: { online: window.__online } }) }), 5); }
  close() { this.readyState = 3; this.onclose && this.onclose({ code: 1006, reason: '' }); } addEventListener() {} removeEventListener() {} };
window.__state = (online) => { window.__online = online; const s = window.__sockets[window.__sockets.length - 1];
  s.onmessage({ data: JSON.stringify({ type: 'robot_state', state: { online } }) }); };
window.__drop = (code = 1012) => { const s = window.__sockets[window.__sockets.length - 1]; s.readyState = 3; s.onclose && s.onclose({ code, reason: '' }); };
// Bot refuses the socket itself before any word of the robot (4003: too many watchers), every time it is asked.
window.__refuse = 0;
const Sock = window.WebSocket;
window.WebSocket = class extends Sock { send(t) { if (window.__refuse && JSON.parse(t).type === 'join') { const code = window.__refuse; setTimeout(() => { this.readyState = 3; this.onclose && this.onclose({ code, reason: '' }); }, 5); return; } super.send(t); } };
</script>`;
// Live's player, as public/css/style.css and features/channel.css draw it: the slot ends above the bar, or reaches the
// foot over a stage game; the frame takes presses only inside the boxes it reports (bot-embed.js clipPathFor).
const HOST = (game) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
body { margin: 0; background: #111; font: 14px system-ui, sans-serif; }
#player { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #2a3a4a; overflow: hidden; }
.slot { position: absolute; left: 0; right: 0; top: 0; bottom: ${game ? 0 : 64}px; z-index: 4; pointer-events: none; }
.slot iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; pointer-events: auto; }
.unmute-pill { position: absolute; left: 12px; top: 12px; z-index: 20; display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px 8px 11px; border-radius: 999px; background: rgba(0,0,0,0.66); color: #fff; font: 650 13px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.unmute-pill i { display: inline-block; width: 14px; height: 13px; }
#pip { position: absolute; top: 12px; right: 12px; width: 44px; height: 44px; z-index: 20; border-radius: 50%; background: rgba(0,0,0,.6); }
#bar { position: absolute; left: 0; right: 0; bottom: 0; height: 64px; z-index: 5; background: rgba(0,0,0,.5); }
</style></head><body><div id="player"><div class="slot"><iframe src="/frame" title="Robot"></iframe></div>
<span class="unmute-pill"><i></i> Tap for sound</span><button id="pip" aria-label="Picture in picture"></button><div id="bar"></div></div>
<script>
window.__hit = null; window.__sizes = 0;
addEventListener('message', (e) => { const d = e.data || {}; if (d.type !== 'ov-bot-size' || d.mode !== 'overlay') return;
  window.__sizes++; window.__hit = d.hit || [];
  const f = document.querySelector('iframe'); const r = window.__hit.filter((b) => b.w > 0 && b.h > 0);
  f.style.clipPath = r.length ? 'path("' + r.map((b) => 'M' + b.x + ' ' + b.y + ' H' + (b.x + b.w) + ' V' + (b.y + b.h) + ' H' + b.x + ' Z').join(' ') + '")' : ''; });
</script></body></html>`;

// What the frame draws, in the player's coordinates (the frame sits at the player's top left).
const FACTS = `(() => {
    const f = document.querySelector('iframe'), F = f.contentWindow, D = F.document, fr = f.getBoundingClientRect();
    const box = (n) => { const b = n.getBoundingClientRect(); return { x: b.left + fr.left, y: b.top + fr.top, w: b.width, h: b.height, r: b.right + fr.left, b: b.bottom + fr.top }; };
    const shown = (n) => { const b = n.getBoundingClientRect(); return b.width > 0 && b.height > 0 && F.getComputedStyle(n).visibility !== 'hidden'; };
    const parts = {};
    for (const [name, sel] of [['stick', '.bot-stick'], ['slide', '.bot-stick .pad--slide'], ['look', '.bot-slider'], ['drive', '.bot-drive'], ['more', '.bot-more'], ['pill', '.bot-pill']]) {
        const n = D.querySelector(sel); if (n && shown(n)) parts[name] = box(n);
    }
    const drawn = [...D.querySelectorAll('.bot-overlay .bot-control, .bot-overlay button')].filter(shown).length;
    const chip = D.querySelector('[data-bot-away]');
    const keep = (sel) => box(document.querySelector(sel));
    return JSON.stringify({ parts, drawn, chip: chip && shown(chip) ? { ...box(chip), text: chip.textContent } : null,
        reserved: { sound: keep('.unmute-pill'), pip: keep('#pip'), bar: keep('#bar') }, frame: { w: fr.width, h: fr.height },
        hit: window.__hit, loads: F.__loads, deviceOnline: D.querySelector('main').dataset.deviceOnline,
        notice: (() => { const n = D.querySelector('[data-notice]'); return n && shown(n) ? n.textContent : null; })(), sockets: F.__sockets.length });
})()`;
const meets = (a, b) => a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b;

(async () => {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const origin = `http://${req.headers.host}`;
        if (u.pathname === '/' || u.pathname === '/game') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(HOST(u.pathname === '/game')); }
        if (u.pathname === '/refused') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(HOST(false).replace('src="/frame"', 'src="/frame?refuse=4003"')); }
        if (u.pathname === '/frame') {
            const refuse = u.searchParams.get('refuse');
            const html = renderPanel({ robot, profile, role: 'watcher', allowed_commands: [], mode: 'embed', view: 'overlay', signedIn: false, parentOrigins: [origin] });
            res.writeHead(200, { 'content-type': 'text/html' });
            return res.end(html.replace('<head>', `<head>${FRAME_HEAD}${refuse ? `<script>window.__refuse = ${Number(refuse)};</script>` : ''}`));
        }
        const file = u.pathname.startsWith('/panel/') ? path.join(__dirname, '..', 'public', u.pathname.slice(7))
            : u.pathname.startsWith('/shared/') ? path.join(__dirname, '..', 'node_modules', 'openvibe-shared', u.pathname.slice(8)) : null;
        if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-overlay-offline-'));
    const browser = await h.launch({ tmpDir: tmp });
    const open = async (width, height, route = '/') => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.goto(`http://127.0.0.1:${server.address().port}${route}`, { maxMs: 8000 });
        const F = (js) => p.evaluate(`document.querySelector('iframe').contentWindow.${js}`);
        if (!route.includes('refuse')) await h.eventually(async () => assert.strictEqual(await F(`document.querySelector('main').dataset.deviceOnline`), 'false'), { timeout: 8000, every: 50 });
        const facts = async () => JSON.parse(await p.evaluate(FACTS));
        // The frame's boxes reach the page at most five times a second: wait for the next report to say it.
        const settle = async (check) => { let last = null; await h.eventually(async () => { last = await facts(); check(last); }, { timeout: 4000, every: 60 }); return last; };
        const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64')); };
        return { p, F, facts, settle, shot, advance: (ms) => F(`__advance(${ms})`), state: (on) => F(`__state(${on})`) };
    };
    const clear = (f, why) => {
        const names = Object.keys(f.parts);
        for (const n of names) {
            const b = f.parts[n];
            for (const [k, r] of Object.entries(f.reserved)) assert.ok(!meets(b, r), `${why}: the ${n} (${JSON.stringify(b)}) lies under the player's ${k} (${JSON.stringify(r)})`);
            assert.ok(b.x >= 0 && b.y >= 0 && b.r <= f.frame.w + 0.5 && b.b <= f.frame.h + 0.5, `${why}: the ${n} stays inside the frame: ${JSON.stringify(b)} in ${JSON.stringify(f.frame)}`);
        }
        for (const a of names) for (const b of names) if (a < b && !(a === 'stick' && b === 'slide') && !(a === 'slide' && b === 'stick')) {
            assert.ok(!meets(f.parts[a], f.parts[b]), `${why}: the ${a} and the ${b} overlap: ${JSON.stringify(f.parts[a])} ${JSON.stringify(f.parts[b])}`);
        }
        for (const n of ['drive', 'more']) if (f.parts[n]) assert.ok(f.parts[n].w >= 44 && f.parts[n].h >= 44, `${why}: ${n} is a 44 px target: ${JSON.stringify(f.parts[n])}`);
    };
    const nothingDrawn = (f, why) => assert.ok(f.drawn === 0 && !Object.keys(f.parts).length, `${why}: nothing of the robot's is drawn over the picture: ${JSON.stringify(f.parts)} (${f.drawn})`);
    const pressThrough = (f, why) => assert.ok(Array.isArray(f.hit) && f.hit.length && f.hit.every((b) => b.x >= f.frame.w || b.y >= f.frame.h),
        `${why}: the frame reports no box inside itself, so every press reaches the picture: ${JSON.stringify(f.hit)}`);
    const chipClear = (f, why) => {
        assert.ok(f.chip && f.chip.text === 'Robot offline', `${why}: "Robot offline" says it: ${JSON.stringify(f.chip)}`);
        for (const [k, r] of Object.entries(f.reserved)) assert.ok(!meets(f.chip, r), `${why}: "Robot offline" lies under the player's ${k}: ${JSON.stringify(f.chip)} ${JSON.stringify(r)}`);
        assert.ok(f.hit && f.hit.some((b) => b.x <= f.chip.x - 0 + 1 && b.x + b.w >= f.chip.r - 1), `${why}: the chip is inside the frame's clip, so it is seen: ${JSON.stringify(f.hit)}`);
    };

    try {
        for (const [width, height] of [[390, 844], [1280, 800]]) {
            const L = `${width} px`;
            const v = await open(width, height);
            // Offline when the page opens: nothing over the picture, a quiet word that fades.
            let f = await v.facts();
            nothingDrawn(f, `${L}, offline at load`);
            await v.settle((x) => chipClear(x, `${L}, offline at load`));
            await v.shot(`overlay-offline-${width}`);
            await v.advance(4500);
            f = await v.settle((x) => { assert.strictEqual(x.chip, null, `${L}: "Robot offline" fades after a few seconds`); pressThrough(x, `${L}, offline`); });
            nothingDrawn(f, `${L}, offline after the word`);

            // Online: the controls appear without a reload, clear of the player's corners and bar.
            await v.state(true);
            f = await v.settle((x) => assert.ok(x.parts.stick && x.parts.look && x.parts.drive && x.parts.more && x.hit.length >= 4, `${L}: online draws the controls: ${JSON.stringify(x.parts)}`));
            if (width === 390) assert.ok(f.parts.slide, `${L}: and the slide buttons beside the stick`);
            clear(f, `${L}, online`);
            assert.strictEqual(f.chip, null, `${L}: no "Robot offline" while online`);
            assert.strictEqual(f.loads, 1, `${L}: without a reload`);
            await v.shot(`overlay-online-${width}`);

            // A drop of 9 s keeps them; past 10 s they fade out and the word is said once.
            await v.state(false);
            await v.advance(9000);
            f = await v.facts();
            assert.ok(f.parts.stick && f.chip === null, `${L}: a drop of 9 s keeps the controls and says nothing`);
            await v.advance(1500);
            await v.advance(500);
            f = await v.settle((x) => { nothingDrawn(x, `${L}, gone for 11 s`); chipClear(x, `${L}, gone for 11 s`); });
            await v.advance(5000);
            await v.state(false);
            await v.advance(100);
            f = await v.settle((x) => { assert.strictEqual(x.chip, null, `${L}: a second offline report says nothing again`); pressThrough(x, `${L}, gone`); });

            // Back: without a reload; a short drop after it changes nothing.
            await v.state(true);
            f = await v.settle((x) => assert.ok(x.parts.stick && x.parts.look, `${L}: back online, the controls are back`));
            clear(f, `${L}, back`);
            await v.state(false);
            await v.advance(3000);
            await v.state(true);
            await v.advance(12000);
            f = await v.facts();
            assert.ok(f.parts.stick && f.chip === null, `${L}: a 3 s drop never takes them away`);
            // Back just as they start to fade (the report comes late): they stay, and the fade's end does not hide them.
            await v.state(false);
            await v.advance(10000);
            await v.state(true);
            await v.advance(1000);
            f = await v.facts();
            assert.ok(f.parts.stick && f.parts.look, `${L}: online during the fade keeps the controls`);

            // The socket closes (a Bot deploy) and comes back to a robot that stays away: a drop like any other.
            await v.F('__online = false');
            await v.F('__drop()');
            await v.advance(700);
            await v.advance(50);
            await v.advance(10000);
            await v.advance(500);
            f = await v.settle((x) => nothingDrawn(x, `${L}, socket closed and the robot stayed away`));
            assert.strictEqual(f.loads, 1, `${L}: all without a reload`);
            await v.p.close();
        }

        // Bot refuses the socket (4003, too many watchers on a popular stream): nobody said the robot is offline, so the
        // frame never says so, however often it tries again. Nothing is drawn over the picture either.
        for (const [width, height] of [[390, 844]]) {
            const v = await open(width, height, '/refused');
            await h.eventually(async () => assert.ok((await v.facts()).sockets >= 2, 'the refused socket tries again'), { timeout: 8000, every: 50 });
            let f = await v.facts();
            assert.strictEqual(f.chip, null, `${width} px, refused socket: "Robot offline" is not said of a robot nobody reported offline: ${JSON.stringify(f.chip)}`);
            nothingDrawn(f, `${width} px, refused socket`);
            for (let i = 0; i < 6; i++) await v.advance(10000);
            f = await v.facts();
            assert.ok(f.sockets >= 3, `${width} px, refused socket: it keeps trying (${f.sockets})`);
            assert.strictEqual(f.chip, null, `${width} px, refused socket, a minute on: still no "Robot offline": ${JSON.stringify(f.chip)}`);
            await v.p.close();
        }
        // Signed out (4002, no retry) while the robot is online: the controls and their "Sign in again" stay, and the robot
        // is not called offline. The same word shows when the robot's controls were not drawn when it came.
        for (const [width, height] of [[390, 844]]) {
            const v = await open(width, height);
            await v.state(true);
            await v.settle((x) => assert.ok(x.parts.stick, 'online draws the controls'));
            await v.F('__drop(4002)');
            await v.advance(11000);
            await v.advance(500);
            let f = await v.facts();
            assert.ok(f.parts.stick, `${width} px, signed out: the controls stay, nobody said the robot went: ${JSON.stringify(f.parts)}`);
            assert.strictEqual(f.notice, 'Sign in again to drive this robot.', `${width} px, signed out: the way back is still said: ${JSON.stringify(f.notice)}`);
            assert.strictEqual(f.chip, null, `${width} px, signed out: "Robot offline" is not said: ${JSON.stringify(f.chip)}`);
            await v.p.close();

            const w = await open(width, height);
            await w.advance(4500);
            await w.F('__drop(4002)');
            await w.advance(10000);
            f = await w.settle((x) => assert.ok(x.chip && x.chip.text === 'Sign in again to drive this robot.', `${width} px, signed out with nothing drawn: the chip says how to go on: ${JSON.stringify(x.chip)}`));
            nothingDrawn(f, `${width} px, signed out with nothing drawn`);
            for (const [k, r] of Object.entries(f.reserved)) assert.ok(!meets(f.chip, r), `${width} px: the sign-in word lies under the player's ${k}: ${JSON.stringify(f.chip)}`);
            assert.ok(f.chip.r <= f.frame.w, `${width} px: the sign-in word stays inside the frame: ${JSON.stringify(f.chip)}`);
            await w.p.close();
        }

        // Over a stage game the frame reaches the foot, under the bar; the page says how tall the bar is.
        for (const [width, height] of [[390, 844], [1280, 800]]) {
            const v = await open(width, height, '/game');
            await v.p.evaluate(`document.querySelector('iframe').contentWindow.postMessage({ type: 'ov-bot-safe', robot_id: 'rob_off', bottom: 64 }, location.origin)`);
            await v.state(true);
            const f = await v.settle((x) => assert.ok(x.parts.stick && x.parts.look, 'online over a game'));
            clear(f, `${width} px over a game`);
            await v.shot(`overlay-game-${width}`);
            await v.p.close();
        }
        console.log('overlay-offline-chrome: offline draws nothing over the picture and says so briefly; online draws the controls clear of the player\'s corners and bar at 390 and 1280 px; back and forth without a reload');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
