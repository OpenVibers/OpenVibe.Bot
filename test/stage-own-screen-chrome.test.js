'use strict';
/**
 * Each player's own screen over a stream (plan card 84, GAMES-01): a real Shrimp Quest runs on Bot, two made-up viewers
 * watch it on a page laid out like an OpenVibe.Live channel (the player's <video>, its 64 px bar, the robot's overlay
 * framed over the picture, a chat column beside it on a wide screen), and each reads their own numbers and upgrades at
 * 390 px (the You chip and its sheet) and at 1280 px (the card and its Upgrades sheet), in light and dark.
 *
 * The page around the frame answers it the way Live's public/js/bot-embed.js does: a control ticket minted for its
 * signed-in person (POST /api/v1/robots/:id/control-ticket as a service with X-OV-Subject), the video's drawn rect
 * (ov-bot-video) and how much of the frame's foot the bar covers (ov-bot-safe).
 *
 * For each viewer and width: the numbers are the ones Bot sent that viewer alone (the game's players[id]), never the
 * other's; every upgrade the game offers is listed with its price and can be pressed only when its pellets cover it;
 * every button takes a 44 px thumb where it is drawn, above the player's bar, inside the frame, and nothing scrolls
 * sideways. A bought upgrade spends that viewer's pellets on their screen and leaves the other's as it was. Nothing
 * drives the robot: both play as viewers with no robot commands.
 *
 * Found by it (12-23): at 390 px the robot's own way to the full panel (top right over the video) lay over the You sheet's
 * ×, so a viewer closing their sheet opened the panel. An open sheet is now in front (public/panel.css), and only the
 * sheet, so the robot's buttons beside it (at 1280 px) still take theirs (test/stage-sheet-front-chrome.test.js: every
 * point of the robot's controls and of the picture, with an operator's stick).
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
    console.log('stage-own-screen-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const BAR = 64;   // Live's .ch-bot-overlay-slot default bar height (--ch-bot-bar-h)

// Live's channel, reduced: the player 16:9 with its bar over the foot, the overlay frame over the whole picture (a stage
// with a game reaches the bottom, under the bar), and the chat beside it from 900 px.
const watchPage = ({ bot, robot, viewer }) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root { color-scheme: light dark; --bg: #f6f6fa; --fg: #111; } @media (prefers-color-scheme: dark) { :root { --bg: #0b0b10; --fg: #eee; } }
html, body { margin: 0; background: var(--bg); color: var(--fg); font: 14px system-ui; }
.ch { display: flex; flex-wrap: wrap; } .ch-chat { flex: 0 0 340px; min-height: 200px; }
.ch-player { position: relative; flex: 1 1 0; min-width: 0; aspect-ratio: 16 / 9; background: #000; }
@media (max-width: 899px) { .ch-player, .ch-chat { flex: 0 0 100%; } }
.ch-player video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.ch-player iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; z-index: 4; color-scheme: normal; }
.video-overlay { position: absolute; left: 0; right: 0; bottom: 0; height: ${BAR}px; z-index: 10; background: linear-gradient(to top, rgba(0,0,0,.88), transparent); }
</style></head><body><div class="ch"><div class="ch-player" id="video-container"><video muted playsinline autoplay></video>
<iframe src="${bot}/panel/${robot}/embed?mode=overlay" allow="autoplay" sandbox="allow-scripts allow-same-origin allow-popups allow-forms"></iframe>
<div class="video-overlay"></div></div><aside class="ch-chat">Chat</aside></div>
<script>
const BOT = ${JSON.stringify(bot)}, ROBOT = ${JSON.stringify(robot)};
const video = document.querySelector('video'), frame = document.querySelector('iframe');
// A live picture: a canvas stream at 1280 x 720, always moving.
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
    reply({ type: 'ov-bot-safe', bottom: game ? document.querySelector('.video-overlay').getBoundingClientRect().height : 0 });
}
video.addEventListener('loadedmetadata', shape); video.addEventListener('resize', shape); addEventListener('resize', shape); frame.addEventListener('load', shape);
addEventListener('message', async (e) => {
    if (e.source !== frame.contentWindow || e.origin !== BOT || !e.data || e.data.robot_id !== ROBOT) return;
    if (e.data.type === 'ov-bot-stage') { game = e.data.game === true; shape(); return; }
    if (e.data.type !== 'ov-bot-ticket-request') return;
    const out = await (await fetch('/ticket?viewer=${viewer}', { method: 'POST' })).json();
    reply(out.ticket ? { type: 'ov-bot-ticket', ticket: out.ticket } : { type: 'ov-bot-ticket-none', message: 'no ticket' });
});
</script></body></html>`;

// Read in the frame: this viewer's own screen, opened as a person would (the chip or the card's button), every button
// brought into view and measured where it is drawn.
const READ = `(async () => {
    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));   // a viewer's touch: the chips are awake
    const tick = () => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok, 30)));
    const take = (n) => {
        n.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = n.getBoundingClientRect(), cx = b.left + b.width / 2, cy = b.top + b.height / 2, mine = (px, py) => n.contains(document.elementFromPoint(px, py));
        let w = 0, t = 0;
        for (let i = Math.ceil(b.left); i < b.right; i++) w += mine(i, cy);
        for (let i = Math.ceil(b.top); i < b.bottom; i++) t += mine(cx, i);
        // What takes a press at its middle, when it is not this button (named in the failure).
        const top = document.elementFromPoint(cx, cy), over = top && !n.contains(top) ? (top.closest('button, [aria-label]') || top) : null;
        return { w, t, left: b.left, right: b.right, bottom: b.bottom, over: over ? over.getAttribute('aria-label') || over.className.baseVal || over.className : null };
    };
    const narrow = !!document.querySelector('.stage-me');
    let chip = '', stats = '';
    const open = document.querySelector('.stage-sheet .stage-x'); if (open) { open.click(); await tick(); }
    if (narrow) { const me = document.querySelector('.stage-me'); chip = me.textContent; me.click(); }
    else { const card = document.querySelector('.stage-you'); stats = card.querySelector('.stage-you-stats').textContent; card.querySelector('.stage-you-moves').click(); }
    await tick();
    const sheet = document.querySelector('.stage-sheet');
    await Promise.all(sheet.getAnimations().map((a) => a.finished));   // where it comes to rest, not its 8 px slide in
    const tiles = [...sheet.querySelectorAll('.stage-tile')].map((n) => [n.querySelector('span').textContent, n.querySelector('strong').textContent]);
    const moves = [...sheet.querySelectorAll('.stage-move')].map((n) => ({ label: n.querySelector('strong').textContent, words: (n.querySelector('span') || {}).textContent || '', enabled: !n.disabled, ...take(n) }));
    const close = take(sheet.querySelector('.stage-x'));
    sheet.scrollTop = 0;
    const s = sheet.getBoundingClientRect(), de = document.documentElement;
    return JSON.stringify({ narrow, chip, stats, tiles, moves, close, title: sheet.querySelector('.stage-sheet-head strong').textContent,
        sheet: { left: s.left, right: s.right, top: s.top, bottom: s.bottom }, w: innerWidth, h: innerHeight, sideways: de.scrollWidth > de.clientWidth + 1 });
})()`;
// The robot's own way to the full panel (top right over the video): does a press at its middle reach it, and does an open
// sheet lie over it?
const PANEL = `(() => {
    const m = document.querySelector('[data-bot-more]'); if (!m) return null;
    const b = m.getBoundingClientRect(), s = document.querySelector('.stage-sheet'), r = s && s.getBoundingClientRect();
    return { reach: m.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)), under: !!r && r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top };
})()`;
const BUY = (label) => `(() => { const b = [...document.querySelectorAll('.stage-sheet .stage-move')].find((n) => n.querySelector('strong').textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true; })()`;

(async () => {
    let t = null;
    const host = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://x');
        const who = t && t.viewers && t.viewers[u.searchParams.get('viewer')];
        if (u.pathname === '/watch' && who) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(watchPage({ bot: t.base, robot: t.robotId, viewer: u.searchParams.get('viewer') })); }
        // Live's /api/streams/channel/:username/bot/ticket: Bot's ticket for the person signed in on this page.
        if (u.pathname === '/ticket' && who) {
            const r = await t.call('POST', `/api/v1/robots/${t.robotId}/control-ticket`, { cap: ['bot.robot.control'], headers: { 'X-OV-Subject': who.subject } });
            res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(r.json || {}));
        }
        res.writeHead(404); res.end();
    });
    await new Promise((ok) => host.listen(0, '127.0.0.1', ok));
    const live = `http://127.0.0.1:${host.address().port}`;
    t = await boot({ env: { BOT_EMBED_ORIGINS: live } });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-own-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp });
        const alex = t.network.newUser('alex');
        t.viewers = { ana: t.network.newUser('ana'), ben: t.network.newUser('ben') };
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        t.robotId = robot.id;
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        // Idle shrimp smell nothing (sniff 0): each eats only the food dropped on it, so the two counts stay apart.
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest', options: { sniff: 0 } } } });
        assert.strictEqual(made.status, 201, made.text);
        const owner = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
        owner.send({ type: 'join', robot_id: robot.id });
        await owner.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
        const g = t.app.locals.stageGames._games.get(robot.id);
        const lineOf = (who) => g.players0 && g.players0[who.subject];
        const spriteOf = (who) => ((g.lastView && g.lastView.sprites) || []).find((s) => s.player === who.subject);

        const pages = {};
        const open = async (name, width, height, scheme) => {
            const p = await h.openPage(browser, await browser.newContext(), { width, height });
            const contexts = new Map();
            // What the frame's /control socket heard and said (an in-process frame's socket shows on the page's session).
            const socket = { got: [], sent: [] };
            const frameOf = (e, into) => { try { into.push(JSON.parse(e.response.payloadData)); } catch { /* not JSON */ } };
            p.on('Network.webSocketFrameReceived', (e) => frameOf(e, socket.got));
            p.on('Network.webSocketFrameSent', (e) => frameOf(e, socket.sent));
            p.on('Runtime.executionContextCreated', (e) => { const a = e.context.auxData || {}; if (a.isDefault) contexts.set(a.frameId, e.context.id); });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            await p.goto(`${live}/watch?viewer=${name}`, { maxMs: 10000 });
            const frameId = () => p.send('Page.getFrameTree').then((r) => r.frameTree.childFrames[0].frame.id);
            const inFrame = async (expression) => {
                const r = await p.send('Runtime.evaluate', { expression, contextId: contexts.get(await frameId()), returnByValue: true, awaitPromise: true });
                if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
                return r.result.value;
            };
            const resize = async (w, hh, sch) => {
                await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: hh, deviceScaleFactor: 1, mobile: w < 700 });
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: w < 700, maxTouchPoints: 5 });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: sch }] });
            };
            const hostFacts = () => p.evaluate(`(() => { const f = document.querySelector('iframe').getBoundingClientRect(), de = document.documentElement;
                return JSON.stringify({ frame: { x: f.left, y: f.top, w: f.width, h: f.height }, sideways: de.scrollWidth > de.clientWidth + 1 }); })()`).then(JSON.parse);
            pages[name] = { p, inFrame, resize, hostFacts, socket };
            return pages[name];
        };

        await check('two made-up viewers sign in on the page, join the game over the video and play as viewers', async () => {
            for (const [name, x] of [['ana', 0.2], ['ben', 0.8]]) {
                const pg = await open(name, 1280, 800, 'dark');
                await h.eventually(async () => assert.ok(await pg.inFrame(`[...document.querySelectorAll('.stage-bar button')].some((b) => /^Play/.test(b.textContent))`)), { timeout: 15000, every: 100 });
                await pg.inFrame(`[...document.querySelectorAll('.stage-bar button')].find((b) => /^Play/.test(b.textContent)).click()`);
                await h.eventually(async () => assert.ok(await pg.inFrame(`!!document.querySelector('.stage-go')`)), { timeout: 5000, every: 50 });
                await pg.inFrame(`document.querySelector('.stage-go').click()`);
                await h.eventually(() => assert.ok(spriteOf(t.viewers[name]), `${name}'s shrimp is in the tank`), { timeout: 8000, every: 50 });
                // Their own tap on the video swims their shrimp apart from the other's.
                const f = (await pg.hostFacts()).frame;
                const at = { x: f.x + f.w * x, y: f.y + f.h * 0.55 };
                for (const type of ['mousePressed', 'mouseReleased']) await pg.p.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
            }
            await h.eventually(() => {
                const [a, b] = [spriteOf(t.viewers.ana), spriteOf(t.viewers.ben)];
                assert.ok(a && b && a.x < 0.3 && b.x > 0.7 && a.pace === 0 && b.pace === 0, `both swam to their taps and stopped: ${JSON.stringify([a, b])}`);
            }, { timeout: 15000, every: 100 });
        });

        await check('the owner feeds each shrimp: Ana eats a lot, Ben a few, and each line is their own', async () => {
            const feed = (who, count) => { const s = spriteOf(who); owner.send({ type: 'stage_owner', id: `f-${who.subject}`, action: 'food', args: { x: s.x, y: s.y, count } }); };
            feed(t.viewers.ana, 30);
            feed(t.viewers.ben, 2);
            await h.eventually(() => assert.ok(lineOf(t.viewers.ana) && lineOf(t.viewers.ana).hud.pellets >= 10 && lineOf(t.viewers.ben) && lineOf(t.viewers.ben).hud.pellets >= 1, JSON.stringify(g.players0)), { timeout: 8000, every: 50 });
            await t.wait(600);
            owner.send({ type: 'stage_owner', id: 'clear', action: 'clear_food', args: {} });   // nothing left to eat while we look
            await t.wait(400);
            assert.ok(lineOf(t.viewers.ben).hud.pellets < 4, 'Ben cannot afford the cheapest upgrade');
        });

        // What this viewer's screen must show: their own line from Bot, nothing of the other's.
        const expectScreen = (f, who, why) => {
            const line = lineOf(who);
            const want = { Size: String(line.hud.size), Pellets: String(line.hud.pellets), Eaten: String(line.hud.eaten) };
            if (f.narrow) {
                assert.strictEqual(f.chip, `You · Size ${line.hud.size}`, `${why}: the chip`);
                assert.deepStrictEqual(Object.fromEntries(f.tiles), want, `${why}: the sheet's numbers`);
            } else assert.strictEqual(f.stats, `Size ${want.Size} · Pellets ${want.Pellets} · Eaten ${want.Eaten}`, `${why}: the card`);
            assert.strictEqual(f.title, f.narrow ? 'Shrimp Quest' : 'Upgrades', `${why}: the sheet's title`);
            assert.deepStrictEqual(f.moves.map((m) => [m.label, m.words, m.enabled]), line.actions.map((a) => [a.label, a.words, a.enabled]), `${why}: every upgrade, priced, pressable only when paid for`);
            assert.deepStrictEqual(f.moves.map((m) => m.label.replace(/ \(\d+\)$/, '')), ['Faster tail', 'Better nose', 'Glow'], `${why}: Shrimp Quest's three upgrades`);
            for (const m of f.moves.filter((x) => x.enabled)) assert.ok(Number(/\((\d+)\)$/.exec(m.label)[1]) <= line.hud.pellets, `${why}: ${m.label} is paid for`);
        };
        const expectFits = (f, host, why) => {
            for (const [name, b] of [['Close', f.close], ...f.moves.map((m) => [m.label, m])]) {
                assert.ok(b.w >= 44 && b.t >= 44, `${why}: ${name} takes a 44 px thumb where it is drawn (${b.w} × ${b.t}): ${JSON.stringify(b)}`);
                assert.ok(b.left >= 0 && b.right <= f.w + 0.5 && b.bottom <= f.h - BAR + 0.5, `${why}: ${name} is inside the frame, above the player's bar: ${JSON.stringify(b)} in ${f.w} × ${f.h}`);
            }
            assert.ok(f.sheet.left >= 0 && f.sheet.right <= f.w + 0.5 && f.sheet.top >= 0 && f.sheet.bottom <= f.h - BAR + 0.5, `${why}: the sheet is on the picture, above the bar: ${JSON.stringify(f.sheet)}`);
            assert.ok(!f.sideways && !host.sideways, `${why}: nothing scrolls sideways`);
        };
        const look = async (name, width, height, scheme, narrow) => {
            const pg = pages[name];
            await pg.resize(width, height, scheme);
            await h.eventually(async () => assert.strictEqual(await pg.inFrame(`!!document.querySelector(${JSON.stringify(narrow ? '.stage-me' : '.stage-you .stage-you-moves')})`), true), { timeout: 5000, every: 50 });
            // The page has said how much its bar covers at this size (it says so on every resize, as Live does).
            await h.eventually(async () => assert.strictEqual(await pg.inFrame(`document.querySelector('.stage-layer').style.getPropertyValue('--stage-safe-b')`), `${BAR}px`), { timeout: 5000, every: 50 });
            const host = await pg.hostFacts();
            assert.ok(Math.abs(host.frame.w - (width < 900 ? width : width - 340)) < 2, `the player is ${host.frame.w} px wide at ${width}`);
            const f = JSON.parse(await pg.inFrame(READ));
            assert.strictEqual(f.narrow, narrow, `${name} at ${width}: ${narrow ? 'the You chip' : 'the card'}`);
            // Beside the open sheet the robot's own button still takes its press; under it, the sheet does (its × above).
            const panel = await pg.inFrame(PANEL);
            assert.ok(panel, `${name} at ${width}: the robot's Panel button is over the video`);
            assert.ok(panel.reach !== panel.under, `${name} at ${width}: ${JSON.stringify(panel)}`);
            return { f, host, panel };
        };

        for (const [a, b] of [['ana', 'ben'], ['ben', 'ana']]) {
            await check(`${a} at 390 px (light) and ${b} at 1280 px (dark) each read their own pellets and upgrades`, async () => {
                const phone = await look(a, 390, 844, 'light', true);
                expectScreen(phone.f, t.viewers[a], `${a} at 390`);
                expectFits(phone.f, phone.host, `${a} at 390`);
                await pages[a].inFrame(`document.querySelector('.stage-sheet .stage-x').click()`);
                assert.deepStrictEqual(await pages[a].inFrame(PANEL), { reach: true, under: false }, `${a} at 390: the sheet closed, the robot's Panel button takes the press again`);
                const wide = await look(b, 1280, 800, 'dark', false);
                expectScreen(wide.f, t.viewers[b], `${b} at 1280`);
                expectFits(wide.f, wide.host, `${b} at 1280`);
                assert.deepStrictEqual(wide.panel, { reach: true, under: false }, `${b} at 1280: the Upgrades sheet leaves the robot's Panel button pressable`);
            });
        }

        await check('Ana buys an upgrade on her phone: her pellets go down, the next level costs more, Ben\'s screen is as it was', async () => {
            const before = JSON.parse(JSON.stringify(lineOf(t.viewers.ana)));
            const benBefore = JSON.parse(JSON.stringify(lineOf(t.viewers.ben)));
            const nose = before.actions.find((x) => x.args.kind === 'nose');
            assert.ok(nose.enabled, JSON.stringify(before));
            const { f } = await look('ana', 390, 844, 'light', true);
            assert.ok(f.moves.find((m) => m.label === nose.label).enabled);
            assert.strictEqual(await pages.ana.inFrame(BUY(nose.label)), true, 'the move is pressed in her sheet');
            await h.eventually(() => assert.strictEqual(lineOf(t.viewers.ana).hud.nose, 1), { timeout: 6000, every: 50 });
            const cost = Number(/\((\d+)\)$/.exec(nose.label)[1]);
            assert.strictEqual(lineOf(t.viewers.ana).hud.pellets, before.hud.pellets - cost, 'Bot spent her pellets');
            await h.eventually(async () => {
                const tiles = JSON.parse(await pages.ana.inFrame(`JSON.stringify([...document.querySelectorAll('.stage-sheet .stage-tile')].map((n) => [n.querySelector('span').textContent, n.querySelector('strong').textContent]))`));
                assert.deepStrictEqual(Object.fromEntries(tiles).Pellets, String(before.hud.pellets - cost), 'her open sheet shows what is left');
            }, { timeout: 6000, every: 50 });
            const after = await look('ana', 390, 844, 'light', true);
            expectScreen(after.f, t.viewers.ana, 'ana after buying');
            assert.match(after.f.moves.find((m) => m.label.startsWith('Better nose')).words, /level 2 of 5$/, 'the next level is offered');
            assert.deepStrictEqual(lineOf(t.viewers.ben), benBefore, 'Ben\'s line did not move');
            const ben = await look('ben', 1280, 800, 'dark', false);
            expectScreen(ben.f, t.viewers.ben, 'ben after Ana bought');
            assert.strictEqual(ben.f.stats, `Size ${benBefore.hud.size} · Pellets ${benBefore.hud.pellets} · Eaten ${benBefore.hud.eaten}`);
        });

        await check('both play as viewers: Bot gave them no robot command, and their pages sent none', async () => {
            for (const name of Object.keys(t.viewers)) {
                const { got, sent } = pages[name].socket;
                const joined = got.filter((m) => m.type === 'joined');
                assert.ok(joined.length, `${name}'s frame joined`);
                assert.deepStrictEqual([joined[joined.length - 1].role, joined[joined.length - 1].allowed_commands], ['viewer', []], `${name} is a viewer`);
                assert.deepStrictEqual(sent.filter((m) => !/^(join|stage_input|ping|pong|hello)$/.test(m.type)).map((m) => m.type), [], `${name}'s page asked nothing of the robot`);
                assert.ok(sent.some((m) => m.type === 'stage_input'), `${name} played through the stage`);
            }
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        host.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
