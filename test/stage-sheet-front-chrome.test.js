'use strict';
/**
 * An open stage sheet is in front of the robot's own controls over the video, and nothing else of the stage is (12-23,
 * plan card 84). The first fix raised the whole stage layer while a sheet was open: at 600 px the player's You card then
 * lay on the robot's stick (a press at its middle no longer drove), and the picture beside the sheet stopped taking the
 * game's taps. Now only the sheet rises.
 *
 * The owner drives a simulated rover framed over a page laid out like an OpenVibe.Live channel (the player's <video>, its
 * 64 px bar, Live's control ticket, ov-bot-video and ov-bot-safe) and plays the stream's Shrimp Quest. At 390, 600 and
 * 1280 px, for every sheet they can open there (the You sheet or the Upgrades sheet, and the owner's Tools or Players),
 * every point of every robot control that took the press before the sheet opened takes it after, unless the sheet is
 * drawn there, where the sheet takes it; a point of the picture that was the game's is still the game's. A real drag on
 * the stick at 600 px with the Upgrades sheet open sends a drive command. The stream's own elements stay under the robot's
 * controls (a poll over its buttons at the top right), and one running past the picture's foot scrolls nothing. A sheet
 * opened while the chips are still fading back in from idle is in front at once.
 *
 * Skipped (exit 0) without Chrome or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { boot, check, done } = require('./helpers/app');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-sheet-front-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const BAR = 64;   // Live's .ch-bot-overlay-slot default bar height

const watchPage = ({ bot, robot }) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html, body { margin: 0; background: #0b0b10; color: #eee; font: 14px system-ui; }
.ch-player { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #000; }
.ch-player video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.ch-player iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; z-index: 4; color-scheme: normal; }
.video-overlay { position: absolute; left: 0; right: 0; bottom: 0; height: ${BAR}px; z-index: 10; background: linear-gradient(to top, rgba(0,0,0,.88), transparent); }
</style></head><body><div class="ch-player"><video muted playsinline autoplay></video>
<iframe src="${bot}/panel/${robot}/embed?mode=overlay" allow="autoplay" sandbox="allow-scripts allow-same-origin allow-popups allow-forms"></iframe>
<div class="video-overlay"></div></div>
<script>
const BOT = ${JSON.stringify(bot)}, ROBOT = ${JSON.stringify(robot)};
const video = document.querySelector('video'), frame = document.querySelector('iframe');
const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 }), x = c.getContext('2d');
(function paint(t) { x.fillStyle = '#1b4d5c'; x.fillRect(0, 0, 1280, 720); x.fillStyle = '#e0b43f'; x.fillRect((t / 5) % 1280, 600, 40, 40); requestAnimationFrame(paint); })(0);
video.srcObject = c.captureStream(30); video.play().catch(() => {});
const reply = (m) => frame.contentWindow.postMessage(Object.assign({ robot_id: ROBOT }, m), BOT);
let game = false;
function shape() {
    if (!(video.videoWidth > 0)) return;
    const v = video.getBoundingClientRect(), f = frame.getBoundingClientRect(), s = Math.min(v.width / video.videoWidth, v.height / video.videoHeight);
    const w = video.videoWidth * s, hh = video.videoHeight * s;
    reply({ type: 'ov-bot-video', width: video.videoWidth, height: video.videoHeight, rect: { x: v.left - f.left + (v.width - w) / 2, y: v.top - f.top + (v.height - hh) / 2, w, h: hh } });
    reply({ type: 'ov-bot-safe', bottom: game ? ${BAR} : 0 });
}
video.addEventListener('loadedmetadata', shape); video.addEventListener('resize', shape); addEventListener('resize', shape); frame.addEventListener('load', shape);
addEventListener('message', async (e) => {
    if (e.source !== frame.contentWindow || e.origin !== BOT || !e.data || e.data.robot_id !== ROBOT) return;
    if (e.data.type === 'ov-bot-stage') { game = e.data.game === true; shape(); return; }
    if (e.data.type !== 'ov-bot-ticket-request') return;
    const out = await (await fetch('/ticket', { method: 'POST' })).json();
    reply(out.ticket ? { type: 'ov-bot-ticket', ticket: out.ticket } : { type: 'ov-bot-ticket-none', message: 'no ticket' });
});
</script></body></html>`;

// Who takes a press at each point of the robot's controls (every 6 px) and of the picture, in the frame.
const MAP = `(() => {
    const controls = [...document.querySelectorAll('#panel .bot-control')].filter((n) => n.getClientRects().length && !n.closest('.stage-layer'));
    const out = [];
    controls.forEach((n, i) => {
        const b = n.getBoundingClientRect();
        for (let y = Math.ceil(b.top) + 2; y < b.bottom - 1; y += 6) for (let x = Math.ceil(b.left) + 2; x < b.right - 1; x += 6) {
            const at = document.elementFromPoint(x, y);
            out.push({ x, y, control: i + ':' + (n.getAttribute('aria-label') || n.className), mine: !!at && n.contains(at), sheet: !!at && !!at.closest('.stage-sheet'),
                by: at && !n.contains(at) ? String(at.className && at.className.baseVal !== undefined ? at.className.baseVal : at.className) : null });
        }
    });
    const canvas = document.querySelector('.stage-canvas');
    const game = [];
    for (let y = 8; y < innerHeight - ${BAR}; y += 12) for (let x = 8; x < innerWidth - 8; x += 12) if (document.elementFromPoint(x, y) === canvas) game.push({ x, y });
    return JSON.stringify({ out, game });
})()`;
const AFTER = (points) => `(() => {
    const canvas = document.querySelector('.stage-canvas'), s = document.querySelector('.stage-sheet'), r = s.getBoundingClientRect();
    // Its rounded corners and its edge pixel are neither the sheet's nor the control's: 16 px each side of the edge is left out.
    const inside = (p, k) => p.x >= r.left + k && p.x < r.right - k && p.y >= r.top + k && p.y < r.bottom - k;
    const inSheet = (p) => inside(p, 16);
    const edge = (p) => inside(p, -16) && !inSheet(p);
    const controls = [...document.querySelectorAll('#panel .bot-control')].filter((n) => n.getClientRects().length && !n.closest('.stage-layer'));
    const named = (n, i) => i + ':' + (n.getAttribute('aria-label') || n.className);
    const p = ${JSON.stringify(points)};
    const bad = [];
    for (const q of p.out.filter((x) => x.mine && !edge(x))) {
        const at = document.elementFromPoint(q.x, q.y), n = controls.find((c, i) => named(c, i) === q.control);
        if (inSheet(q) ? !(at && s.contains(at)) : !(n && at && n.contains(at))) bad.push({ ...q, inSheet: inSheet(q), now: at ? String(at.className && at.className.baseVal !== undefined ? at.className.baseVal : at.className) : null });
    }
    const game = p.game.filter((q) => !inside(q, -16));
    const lost = game.filter((q) => document.elementFromPoint(q.x, q.y) !== canvas).map((q) => { const at = document.elementFromPoint(q.x, q.y); return { ...q, now: at ? String(at.className && at.className.baseVal !== undefined ? at.className.baseVal : at.className) + '|' + (at.textContent || '').slice(0, 24) : null }; });
    // The frame never scrolls (the layer would leave the robot's controls and the page's video behind): try, as a focus would.
    const se = document.scrollingElement; se.scrollTop = 400; se.scrollLeft = 400;
    const scrolled = [se.scrollLeft, se.scrollTop]; se.scrollTop = 0; se.scrollLeft = 0;
    return JSON.stringify({ scrolled, polls: document.querySelectorAll('.stage-elements .stage-poll').length, bad: bad.slice(0, 8), badCount: bad.length, checked: p.out.filter((x) => x.mine).length, underSheet: p.out.filter((x) => x.mine && inSheet(x)).length,
        game: game.length, lost: lost.slice(0, 8), lostCount: lost.length, title: s.getAttribute('aria-label') });
})()`;

(async () => {
    let t = null;
    const host = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/watch' && t) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(watchPage({ bot: t.base, robot: t.robotId })); }
        if (u.pathname === '/ticket' && t) {
            const r = await t.call('POST', `/api/v1/robots/${t.robotId}/control-ticket`, { cap: ['bot.robot.control'], headers: { 'X-OV-Subject': t.alex.subject } });
            res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(r.json || {}));
        }
        res.writeHead(404); res.end();
    });
    await new Promise((ok) => host.listen(0, '127.0.0.1', ok));
    const live = `http://127.0.0.1:${host.address().port}`;
    t = await boot({ env: { BOT_EMBED_ORIGINS: live } });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-front-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp });
        t.alex = t.network.newUser('alex');
        const { robot } = await t.robot(t.alex, { name: 'Rover', profile_id: 'sim.rover' });
        t.robotId = robot.id;
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: t.alex, body: { kind: 'game', props: { template: 'shrimp-quest', options: { sniff: 0 } } } });
        assert.strictEqual(made.status, 201, made.text);
        // Two of the stream's own elements: a poll over the robot's buttons at the top right (it has a z-index of its own,
        // and stays under them), and one at the foot whose answers run past the picture (nothing may scroll for it).
        for (const place of [{ x: 0.55, y: 0, w: 0.45, h: 0.2 }, { x: 0.3, y: 0.9, w: 0.3, h: 0.1 }]) {
            const poll = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: t.alex, body: { kind: 'poll', props: { question: 'What next?', choices: ['Pellets', 'Algae wafer', 'Blanched spinach'] }, place: { overlay: place } } });
            assert.strictEqual(poll.status, 201, poll.text);
        }

        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        const contexts = new Map();
        const sent = [];
        p.on('Network.webSocketFrameSent', (e) => { try { sent.push(JSON.parse(e.response.payloadData)); } catch { /* not JSON */ } });
        p.on('Runtime.executionContextCreated', (e) => { const a = e.context.auxData || {}; if (a.isDefault) contexts.set(a.frameId, e.context.id); });
        await p.goto(`${live}/watch`, { maxMs: 10000 });
        const frameId = () => p.send('Page.getFrameTree').then((r) => r.frameTree.childFrames[0].frame.id);
        const inFrame = async (expression) => {
            const r = await p.send('Runtime.evaluate', { expression, contextId: contexts.get(await frameId()), returnByValue: true, awaitPromise: true });
            if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
            return r.result.value;
        };
        const settle = () => inFrame(`(async () => { for (let i = 0; i < 3; i++) await new Promise((ok) => requestAnimationFrame(() => setTimeout(ok, 30)));
            await Promise.all(document.getAnimations().filter((a) => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest('.stage-sheet')).map((a) => a.finished)); return true; })()`);
        const resize = async (w, hh) => {
            await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: hh, deviceScaleFactor: 1, mobile: w < 700 });
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: w < 700, maxTouchPoints: 5 });
        };
        const wake = () => inFrame(`document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); true`);
        const closeAll = () => inFrame(`(() => { const x = document.querySelector('.stage-sheet .stage-x'); if (x) x.click(); return !document.querySelector('.stage-sheet'); })()`);

        await check('the owner joins the stream\'s game over the video, the rover\'s controls with it', async () => {
            await h.eventually(async () => assert.ok(await inFrame(`[...document.querySelectorAll('.stage-bar button')].some((b) => /^Play/.test(b.textContent))`)), { timeout: 15000, every: 100 });
            await inFrame(`[...document.querySelectorAll('.stage-bar button')].find((b) => /^Play/.test(b.textContent)).click()`);
            await h.eventually(async () => assert.ok(await inFrame(`!!document.querySelector('.stage-go')`)), { timeout: 5000, every: 50 });
            await inFrame(`document.querySelector('.stage-go').click()`);
            await h.eventually(async () => assert.ok(await inFrame(`!!document.querySelector('.stage-you .stage-you-moves')`)), { timeout: 8000, every: 50 });
            assert.ok(await inFrame(`!!document.querySelector('#panel .bot-stick')`), 'the rover\'s stick is over the video');
        });

        const sheets = [
            [390, 844, 'the You sheet', `document.querySelector('.stage-me').click()`],
            [390, 844, 'the Tools sheet', `document.querySelector('.stage-bar button[aria-haspopup="dialog"]').click()`],
            [600, 900, 'the Upgrades sheet', `document.querySelector('.stage-you .stage-you-moves').click()`],
            [600, 900, 'the Players sheet', `document.querySelector('.stage-bar button[aria-haspopup="dialog"]').click()`],
            [1280, 800, 'the Upgrades sheet', `document.querySelector('.stage-you .stage-you-moves').click()`],
            [1280, 800, 'the Players sheet', `document.querySelector('.stage-bar button[aria-haspopup="dialog"]').click()`],
        ];
        for (const [w, hh, name, openIt] of sheets) {
            await check(`at ${w} px ${name} is in front of the robot's controls, and only the sheet is`, async () => {
                await resize(w, hh);
                await h.eventually(async () => assert.strictEqual(await inFrame(`!!document.querySelector(${JSON.stringify(w < 560 ? '.stage-me' : '.stage-you .stage-you-moves')})`), true), { timeout: 5000, every: 50 });
                await h.eventually(async () => assert.strictEqual(await inFrame(`document.querySelector('.stage-layer').style.getPropertyValue('--stage-safe-b')`), `${BAR}px`), { timeout: 5000, every: 50 });
                await h.eventually(async () => assert.ok(await closeAll()), { timeout: 3000, every: 50 });
                await wake();
                await settle();
                const before = JSON.parse(await inFrame(MAP));
                assert.ok(before.out.some((q) => q.mine && /stick/.test(q.control)), `at ${w} px the stick takes its press before a sheet opens`);
                await wake();
                await inFrame(openIt);
                await h.eventually(async () => assert.ok(await inFrame(`!!document.querySelector('.stage-sheet')`)), { timeout: 3000, every: 50 });
                await settle();
                const r = JSON.parse(await inFrame(AFTER(before)));
                assert.ok(r.checked > 50, `points measured: ${JSON.stringify(r)}`);
                assert.strictEqual(r.polls, 2, 'the stream\'s two polls are drawn');
                assert.deepStrictEqual(r.scrolled, [0, 0], `at ${w} px with ${name} open, the frame scrolls`);
                assert.strictEqual(r.badCount, 0, `at ${w} px with ${name} (${r.title}) open, a robot control's press goes elsewhere, or the sheet is under it: ${JSON.stringify(r.bad)} (${r.badCount} of ${r.checked}, ${r.underSheet} under the sheet)`);
                assert.strictEqual(r.lostCount, 0, `at ${w} px with ${name} open, the picture beside it no longer takes the game's tap: ${JSON.stringify(r.lost)} (${r.lostCount} of ${r.game})`);
                if (w < 560) assert.ok(r.underSheet > 0, `at ${w} px the sheet lies over the robot's controls and takes the press there`);
            });
        }

        await check('at 390 px the You sheet opened as the chips come back from idle is in front at once', async () => {
            await resize(390, 844);
            await h.eventually(async () => assert.strictEqual(await inFrame(`!!document.querySelector('.stage-me')`), true), { timeout: 5000, every: 50 });
            await h.eventually(async () => assert.ok(await closeAll()), { timeout: 3000, every: 50 });
            // Opened and closed by its own × (a sheet the resize took off the screen still counts as open, and keeps the chips up).
            await inFrame(`document.querySelector('.stage-me').click(); true`);
            await h.eventually(async () => assert.ok(await inFrame(`!!document.querySelector('.stage-sheet .stage-x')`)), { timeout: 3000, every: 50 });
            await inFrame(`document.querySelector('.stage-sheet .stage-x').click(); document.activeElement && document.activeElement.blur(); document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); true`);
            // Untouched, the chips fade away (stage-view.js IDLE_MS).
            // All the way: a fade-out cut short comes back in less than its half second.
            await h.eventually(async () => assert.ok(await inFrame(`(() => { const c = document.querySelector('.stage-chrome'); return document.querySelector('.stage-layer').classList.contains('is-idle') && getComputedStyle(c).opacity === '0' && !c.getAnimations().length; })()`), 'the chips faded away'), { timeout: 10000, every: 100 });
            const before = JSON.parse(await inFrame(MAP));
            // A touch brings them back over half a second; the You chip is pressed half-way through it (the fade held there).
            const fading = await inFrame(`(() => {
                document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
                const chrome = document.querySelector('.stage-chrome');
                getComputedStyle(chrome).opacity;
                const fades = chrome.getAnimations();
                for (const a of fades) { a.pause(); a.currentTime = 250; }
                const mid = getComputedStyle(chrome).opacity;
                document.querySelector('.stage-me').click();
                return { fades: fades.length, mid: Number(mid) };
            })()`);
            assert.ok(fading.fades > 0 && fading.mid > 0 && fading.mid < 1, `the chips were fading in: ${JSON.stringify(fading)}`);
            await settle();
            const r = JSON.parse(await inFrame(AFTER(before)));
            assert.ok(r.underSheet > 0, `the sheet lies over the robot's controls: ${JSON.stringify(r)}`);
            assert.strictEqual(r.badCount, 0, `a sheet opened as the chips wake is under the robot's controls: ${JSON.stringify(r.bad)} (${r.badCount} of ${r.checked})`);
            await inFrame(`document.querySelector('.stage-chrome').getAnimations().forEach((a) => a.finish()); true`);
        });

        await check('at 600 px a drag on the stick with the Upgrades sheet open drives the rover', async () => {
            await resize(600, 900);
            await h.eventually(async () => assert.strictEqual(await inFrame(`!!document.querySelector('.stage-you .stage-you-moves')`), true), { timeout: 5000, every: 50 });
            await h.eventually(async () => assert.ok(await closeAll()), { timeout: 3000, every: 50 });
            await wake();
            await inFrame(`document.querySelector('.stage-you .stage-you-moves').click()`);
            await settle();
            const at = JSON.parse(await inFrame(`JSON.stringify((() => { const b = document.querySelector('#panel .bot-stick').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })())`));
            assert.ok(await inFrame(`!!document.querySelector('.stage-sheet')`), 'the sheet is open');
            const f = JSON.parse(await p.evaluate(`JSON.stringify(document.querySelector('iframe').getBoundingClientRect())`));
            const drives = () => sent.filter((m) => m.type === 'command' && m.kind === 'drive').length;
            const was = drives();
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: false });
            const X = f.left + at.x, Y = f.top + at.y;
            await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: X, y: Y, button: 'left', buttons: 1, clickCount: 1 });
            for (let i = 1; i <= 6; i++) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: X, y: Y - i * 6, button: 'left', buttons: 1 });
            await h.eventually(() => assert.ok(drives() > was, `the stick sent a drive: ${JSON.stringify(sent.slice(-6))}`), { timeout: 4000, every: 50 });
            await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: X, y: Y - 36, button: 'left', buttons: 0, clickCount: 1 });
            assert.ok(await inFrame(`!!document.querySelector('.stage-sheet')`), 'the sheet stays open');
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        host.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
