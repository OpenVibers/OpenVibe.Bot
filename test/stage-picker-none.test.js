'use strict';
/**
 * A stage game without characters starts at once (12-31: a keypad game on a stream.stage robot, played from
 * /stage/play/<robot>). Its Play opened a sheet that offered one shrimp called Default. A game that says
 * meta.picker: 'none' now joins when Play is pressed: the page sends the join with no sheet, a key from someone not in
 * the game yet joins them first (as a chat move does), and !play joins as before. Games that say nothing, or
 * 'swatch', keep their picker and "Join first.".
 *
 *   node test/stage-picker-none.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { metaOf } = require('../server/stage/games');
const { boot, check, done } = require('./helpers/app');

const GAME = (picker) => `module.exports = {
  meta: { name: 'Keys', ${picker ? `picker: '${picker}', ` : ''}input: { tap: false, keys: ['left', 'a'], a: 'Harvest' } },
  init(world) { world.in = {}; world.log = []; },
  join(world, player, args) { world.in[player.id] = true; world.log.push('join:' + (args.style || '')); },
  leave(world, player) { delete world.in[player.id]; world.log.push('leave'); },
  input(world, player, input) { if (input.type === 'key') world.log.push(input.key + (input.down ? ':down' : ':up')); },
  tick() {},
  view(world) { return { sprites: [], hud: { n: Object.keys(world.in).length, log: world.log.slice(-4).join(' ') } }; },
};`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await check('meta.picker takes none beside sprite and swatch; anything else is sprite', () => {
        assert.strictEqual(metaOf({ picker: 'none' }).picker, 'none');
        assert.strictEqual(metaOf({ picker: 'swatch' }).picker, 'swatch');
        assert.strictEqual(metaOf({ picker: 'nothing' }).picker, 'sprite');
        assert.strictEqual(metaOf({}).picker, 'sprite');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    const socks = [];
    const stage = async (picker) => {
        const { robot } = await t.robot(alex, { name: `Keys ${picker || 'sprite'}`, profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME(picker) } });
        assert.strictEqual(made.status, 201, made.text);
        return robot;
    };
    const open = async (u, robot) => {
        const s = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(u)}` } });
        socks.push(s);
        s.send({ type: 'join', robot_id: robot.id });
        await s.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
        return s;
    };
    const ask = async (s, id, input) => { s.send({ type: 'stage_input', id, input }); return s.waitFor((m) => m.type === 'stage_result' && m.id === id, 6000); };
    const logHas = (s, re) => s.waitFor((m) => m.type === 'stage_view' && m.view && m.view.hud && re.test(String(m.view.hud.log || '')), 6000);
    let browser = null;
    try {
        const keys = await stage('none');
        const owner = await open(alex, keys);   // the owner's page stays open, so the game keeps running

        await check('every viewer\'s frame says picker none', async () => {
            const st = owner.messages.find((m) => m.type === 'stage' && m.game);
            assert.strictEqual(st.game.picker, 'none');
        });

        await check('a key from someone not in the game joins them first, then plays', async () => {
            const ws = await open(bob, keys);
            const r = await ask(ws, 'k1', { type: 'key', key: 'left', down: true });
            assert.strictEqual(r.ok, true, JSON.stringify(r));
            await logHas(owner, /join: left:down/);
            await ask(ws, 'k2', { type: 'key', key: 'left', down: false });
        });

        await check('a key pressed and let go while their join waits for their kept progress: join, down, up, in order', async () => {
            // A slow database: the stage_saves lookup waits until let go. The key-up came straight after the key-down
            // and the game heard it first (refused), then the join, then the key-down: the key stayed held.
            const dana = t.network.newUser('dana');
            const ws = await open(dana, keys);
            let release; const gate = new Promise((r) => { release = r; });
            const maybe = t.db.maybe.bind(t.db);
            t.db.maybe = async (sql, ...a) => { if (/stage_saves/.test(sql)) await gate; return maybe(sql, ...a); };
            try {
                ws.send({ type: 'stage_input', id: 'd1', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'd2', input: { type: 'key', key: 'a', down: false } });
                // Answered at once (not a Mod), so the two keys before it were taken in.
                ws.send({ type: 'stage_owner', id: 'd3', action: 'reset' });
                await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'd3', 6000);
            } finally { release(); t.db.maybe = maybe; }
            const seen = await logHas(owner, /a:down/);
            assert.match(seen.view.hud.log, /join: a:down a:up$/);
        });

        await check('!play joins at once and names the keys', async () => {
            const r = await t.call('POST', `/api/v1/robots/${keys.id}/stage/chat`, { token: live, headers: { 'X-OV-Subject': cara.subject }, body: { word: 'play', name: 'cara' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.handled, r.json.ok], [true, true]);
            assert.match(r.json.message, /^You joined Keys\. Play with !left, !a\.$/);
        });

        await check('a game that says nothing keeps its picker: a key first is still "Join first."', async () => {
            const plain = await stage(null);
            await open(alex, plain);
            const ws = await open(cara, plain);
            const st = ws.messages.find((m) => m.type === 'stage' && m.game);
            assert.strictEqual(st.game.picker, 'sprite');
            const r = await ask(ws, 'p1', { type: 'key', key: 'left', down: true });
            assert.deepStrictEqual([r.ok, r.error], [false, 'Join first.']);
        });

        if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
            console.log('stage-picker-none: browser part skipped (no Chrome; set CHROME_BIN)');
        } else {
            browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-picker-none-')) });
            for (const width of [390, 1280]) {
                await check(`in Chrome at ${width} px: Play on the play page joins at once, no sheet`, async () => {
                    const ctx = await browser.newContext();
                    const pg = await h.openPage(browser, ctx, { width, height: width < 600 ? 844 : 800 });
                    try {
                        await pg.goto(`${t.base}/stage/play/${keys.id}`, { maxMs: 10000 });
                        const until = async (expr, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await pg.evaluate(expr); if (v) return v; await wait(40); } return false; };
                        const play = `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === 'Play Keys')`;
                        assert.ok(await until(`!!${play}`), 'the page shows Play Keys');
                        await pg.evaluate(`${play}.click()`);
                        assert.ok(await until(`!${play}`), 'Play is gone: they are playing');
                        const seen = await pg.evaluate(`JSON.stringify({ sheet: !!document.querySelector('.stage-sheet'), leave: [...document.querySelectorAll('.stage-chip')].some((b) => b.textContent === 'Leave') })`);
                        assert.deepStrictEqual(JSON.parse(seen).sheet, false, 'no picker sheet opened');
                        await logHas(owner, /join:(?: |$)/);
                        assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                    } finally { await pg.close(); await ctx.dispose(); }
                });
            }
        }
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
