'use strict';
/**
 * A player's own meters (12-10, Maticus's air and poop meters; the write-up's "player HUD"): players[id].meters
 * [{ key, label, v 0..1, color, alert }] reaches that player alone, cleaned (four at most, a key each), and the viewer
 * draws them: labelled bars on the player's card on a computer, thin bars along the You chip on a phone with labelled
 * rows in its sheet. The bars are kept between frames so they glide, and they never take the Stage's own meter
 * element's classes.
 *
 *   node test/stage-player-meters.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { cleanView } = require('../server/stage/catalog');
const { boot, check, done } = require('./helpers/app');
const h = require('openvibe-shared/browser-harness');

const GAME = `module.exports = {
  meta: { name: 'Meters', input: { tap: true, keys: [] } },
  init(world) { world.p = {}; },
  join(world, player) { world.p[player.id] = { air: 1 }; },
  leave(world, player) { delete world.p[player.id]; },
  input(world, player, input) { const p = world.p[player.id]; if (p && input.type === 'tap') p.air = 0.1; },
  tick() {},
  view(world) {
    const ids = Object.keys(world.p);
    return {
      sprites: ids.map((id) => ({ id, player: id, x: 0.5, y: 0.5 })),
      players: Object.fromEntries(ids.map((id) => [id, { hud: {}, meters: [{ key: 'air', label: 'Air', v: world.p[id].air, color: '#5fb8e0', alert: world.p[id].air < 0.2 }] }])),
    };
  },
};`;

const PAGE = `<!doctype html><html data-ov-motion="full"><head><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/panel/panel.css"></head><body style="margin:0;background:#000">
<div data-bot-overlay style="position:relative;width:100vw;height:100vh"></div>
<script src="/panel/stage-art.js"></script><script src="/panel/stage-view.js"></script></body></html>`;

const frame = (meters) => ({
    type: 'stage', elements: [],
    game: { element: 'g1', name: 'Shrimp Quest', running: true, playing: true, tick_hz: 10, n: 1, you_labels: { size: 'Size' },
        view: { sprites: [] }, you: { hud: { size: 3 }, actions: [], meters } },
});

(async () => {
    await check('cleaning: four at most, a key each, 0 to 1, a colour, alert only when true', async () => {
        const v = cleanView({ sprites: [], players: {
            usr_a: { hud: {}, meters: [
                { key: 'air', label: 'Air', v: 1.7, color: '#5fb8e0', alert: true },
                { key: 'air', v: 0.2 },
                { key: 'bad key', v: 0.5 },
                { key: 'poop', v: -1, color: 'brown', alert: 'yes' },
                { key: 'lvl', label: 'x'.repeat(40), v: 0.333333 },
                { key: 'nan', v: 'x' },
                { key: 'm4', v: 0.4 },
                { key: 'm5', v: 0.5 },
            ] },
            usr_b: { hud: {}, meters: [] },
        } });
        assert.deepStrictEqual(v.players.usr_a.meters, [
            { key: 'air', label: 'Air', v: 1, color: '#5fb8e0', alert: true },
            { key: 'poop', label: 'poop', v: 0 },
            { key: 'lvl', label: 'x'.repeat(24), v: 0.3333 },
            { key: 'm4', label: 'm4', v: 0.4 },
        ]);
        assert.ok(!('meters' in v.players.usr_b), 'no meters, no field');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME } });
        assert.strictEqual(made.status, 201, made.text);
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('a player gets their own meters, and the game raises the alert', async () => {
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            const full = await ws.waitFor((m) => m.type === 'stage_view' && m.you && m.you.meters, 6000);
            assert.deepStrictEqual(full.you.meters, [{ key: 'air', label: 'Air', v: 1, color: '#5fb8e0' }]);
            ws.send({ type: 'stage_input', id: 't', input: { type: 'tap', x: 0.5, y: 0.5 } });
            const low = await ws.waitFor((m) => m.type === 'stage_view' && m.you && m.you.meters && m.you.meters[0].alert, 6000);
            assert.strictEqual(low.you.meters[0].v, 0.1);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
    }

    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        console.log('stage-player-meters: browser part skipped (no Chrome; set CHROME_BIN)');
        return done();
    }
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE); }
        const file = path.join(__dirname, '..', 'public', u.pathname.replace(/^\/panel\//, ''));
        if (!u.pathname.startsWith('/panel/') || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-meters-')) });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        const open = async (width) => {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
            await p.goto(base + '/', { maxMs: 8000 });
            const until = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { const v = await p.evaluate(expr); if (v) return v; await wait(50); } return false; };
            assert.ok(await until('!!window.OVStage'), 'the viewer loaded');
            await p.evaluate(`OVStage.connect(() => {}); OVStage.onFrame(${JSON.stringify(frame([{ key: 'air', label: 'Air', v: 0.6, color: '#5fb8e0' }, { key: 'poop', label: 'Poop', v: 0.9, alert: true }]))})`);
            return { p, until };
        };

        await check('a computer: labelled bars on the player\'s card, kept and updated between frames', async () => {
            const { p, until } = await open(1280);
            assert.ok(await until(`document.querySelectorAll('.stage-you .stage-pms .stage-pm').length === 2`), 'two meters on the card');
            const first = await p.evaluate(`(() => { const m = document.querySelector('.stage-you .stage-pm'); window.__air = m; const f = m.querySelector('.stage-pm-fill');
                return { label: m.querySelector('.stage-pm-label').textContent, role: m.getAttribute('role'), now: m.getAttribute('aria-valuenow'),
                    v: m.style.getPropertyValue('--v'), w: f.getBoundingClientRect().width, track: m.querySelector('.stage-pm-track').getBoundingClientRect().width,
                    alert: document.querySelectorAll('.stage-you .stage-pm')[1].classList.contains('is-alert') }; })()`);
            assert.strictEqual(first.label, 'Air');
            assert.strictEqual(first.role, 'meter');
            assert.strictEqual(first.now, '60');
            assert.strictEqual(first.v, '0.6');
            assert.ok(first.track > 40 && Math.abs(first.w - first.track * 0.6) < 2, `the fill is 60 % of its track (${first.w} of ${first.track})`);
            assert.strictEqual(first.alert, true, 'the poop meter pulses');
            await p.evaluate(`OVStage.onFrame({ type: 'stage_view', n: 2, view: { sprites: [] }, you: { hud: { size: 3 }, actions: [], meters: [{ key: 'air', label: 'Air', v: 0.2 }] } })`);
            const next = await p.evaluate(`(() => { const ms = document.querySelectorAll('.stage-you .stage-pm'); return { n: ms.length, same: ms[0] === window.__air, v: ms[0].style.getPropertyValue('--v') }; })()`);
            assert.deepStrictEqual(next, { n: 1, same: true, v: '0.2' }, 'the same bar moves (it glides); a meter left out is gone');
            const own = await p.evaluate(`document.querySelectorAll('.stage-meter, .stage-meter-fill, .stage-meter-track').length`);
            assert.strictEqual(own, 0, 'the Stage\'s own meter element classes are not used');
        });

        await check('a phone: thin bars along the You chip, labelled rows in its sheet', async () => {
            const { p, until } = await open(390);
            assert.ok(await until(`!!document.querySelector('.stage-me .stage-pms')`), 'the chip has the meters');
            const chip = await p.evaluate(`(() => { const me = document.querySelector('.stage-me'); const box = me.querySelector('.stage-pms'); const r = me.getBoundingClientRect(); const b = box.getBoundingClientRect();
                return { text: me.querySelector('.stage-me-text').textContent, hidden: box.getAttribute('aria-hidden'), labels: box.querySelectorAll('.stage-pm-label').length,
                    inside: b.left >= r.left && b.right <= r.right && b.bottom <= r.bottom + 0.5, h: box.querySelector('.stage-pm-track').getBoundingClientRect().height,
                    docW: document.documentElement.scrollWidth }; })()`);
            assert.strictEqual(chip.text, 'You · Size 3');
            assert.strictEqual(chip.hidden, 'true', 'the chip\'s bars are not read out (the sheet names them)');
            assert.strictEqual(chip.labels, 0);
            assert.ok(chip.inside, 'the bars sit inside the chip');
            assert.strictEqual(chip.h, 3);
            assert.strictEqual(chip.docW, 390, 'no sideways scroll');
            await p.evaluate(`document.querySelector('.stage-me').click()`);
            assert.ok(await until(`document.querySelectorAll('.stage-sheet .stage-pms .stage-pm').length === 2`), 'the sheet lists both');
            const rows = await p.evaluate(`[...document.querySelectorAll('.stage-sheet .stage-pm')].map((m) => m.querySelector('.stage-pm-label').textContent + ' ' + m.querySelector('.stage-pm-pct').textContent)`);
            assert.deepStrictEqual(rows, ['Air 60%', 'Poop 90%']);
        });
    } finally {
        await browser.close();
        server.close();
        done();
    }
})();
