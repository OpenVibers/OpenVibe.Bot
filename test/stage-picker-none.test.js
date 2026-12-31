'use strict';
/**
 * A stage game without characters starts at once (12-31: a keypad game on a stream.stage robot, played from
 * /stage/play/<robot>). Its Play opened a sheet that offered one shrimp called Default. A game that says
 * meta.picker: 'none' now joins when Play is pressed: the page sends the join with no sheet, a key from someone not in
 * the game yet joins them first (as a chat move does), and !play joins as before. Games that say nothing, or
 * 'swatch', keep their picker and "Join first.".
 *
 * The review on 7d55df26 (12-31) found three ways a player ended where they did not ask to be:
 *   held-leave-press  a key pressed after Leave while the first join still waited went in behind that Leave with no join
 *                     of its own: the game heard join, a:down, leave, left:down and the player was out.
 *   late-up           a key held through Leave and let go before Leave's answer joined them again: out on the page, in
 *                     the game.
 *   reverse-joins     two Plays, the second's kept progress read first: join, leave, then the first join put them back.
 * The review on ff1d1c55 (12-31) found one more:
 *   press-during-leave a key pressed after Leave, before its answer, joined them again behind it: the page showed Play,
 *                     dropped the key's release, and the game kept them in with the key held.
 * The review on 4ad3a417 (12-31) found four:
 *   delayed-leave     the page stopped waiting for Leave's answer after 5 s: a press at 5000 ms went out and joined them
 *                     again, with the key held in the game and in the page.
 *   unheld-leave      a Leave from someone the game does not hold was never answered, so the page waited on it.
 *   stray-tap         a tap on the picture joined a game with nothing to pick (one that takes no taps, too).
 *   stuck-progress    a lookup of kept progress that never answered left the player "Busy" for good, their Leave held.
 * The review on 32161cad (12-31) found one more:
 *   retry-timeout-then-leave  a repeat Play from someone in the game, its lookup given up, took them out on Bot while the
 *                     game kept them: their next Leave was answered and never reached the game (HUD n=1).
 * Each check plays its own game, so its log holds only its own moves, and ends on an owner's mark: everything sent
 * before the mark has reached the game when the mark shows.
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
  input(world, player, input) { if (input.type === 'key' || input.type === 'button') world.log.push(input.key + (input.down ? ':down' : ':up')); },
  owner(world, action) { world.log.push(action); },
  tick() {},
  view(world) { return { sprites: [], hud: { n: Object.keys(world.in).length, log: world.log.join(' ') } }; },
};`;
// The same keypad with one button of its own (a hold): its release after Leave must not join them again either.
const BUTTONS = GAME('none').replace(`a: 'Harvest' }`, `a: 'Harvest', buttons: [{ key: 'fire', label: 'Fire' }] }`);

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
    // A second owner for the later checks: a robot and its game are two of an owner's 30 manage calls a minute.
    const dana = t.network.newUser('dana');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    const socks = [];
    let robots = 0;
    const stage = async (code, by = alex) => {
        const { robot } = await t.robot(by, { name: `Keys ${++robots}`, profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: by, body: { kind: 'game', code } });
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
    /** A game of its own, with the owner's page open on it (so it keeps running), and a player's. */
    const fresh = async (code = GAME('none'), by = alex) => {
        const robot = await stage(code, by);
        const owner = await open(by, robot);
        const user = t.network.newUser(`p${robots}`);
        const player = await open(user, robot);
        return { robot, owner, ws: player, user };
    };
    const result = (s, id) => s.waitFor((m) => m.type === 'stage_result' && m.id === id, 6000);
    const ask = async (s, id, input) => { s.send({ type: 'stage_input', id, input }); return result(s, id); };
    const logHas = (s, re) => s.waitFor((m) => m.type === 'stage_view' && m.view && m.view.hud && re.test(String(m.view.hud.log || '')), 6000);
    /** The owner's mark: when the game logs it, every move sent before it has reached the game. → that view's hud. */
    const mark = async (owner, name) => {
        owner.send({ type: 'stage_owner', id: name, action: name });
        await result(owner, name);
        return (await logHas(owner, new RegExp(`(?:^| )${name}$`))).view.hud;
    };
    /** The player's own messages before this one were taken in: a tool they may not use is refused at once. */
    const taken = async (s, id) => { s.send({ type: 'stage_owner', id, action: 'food' }); await result(s, id); };
    /**
     * A slow database: the lookup of kept progress (stage_saves) waits until let go, the first `first` of them (all,
     * unless said). → { release, quick }: quick resolves once a lookup that did not wait has been answered and its
     * caller has moved on.
     */
    const slowSaves = (first = Infinity) => {
        let release; const gate = new Promise((r) => { release = r; });
        let quick; const quickDone = new Promise((r) => { quick = r; });
        let n = 0;
        const maybe = t.db.maybe;
        t.db.maybe = async (sql, ...a) => {
            if (!/stage_saves/.test(sql)) return maybe(sql, ...a);
            if (n++ < first) { await gate; return maybe(sql, ...a); }
            const out = await maybe(sql, ...a);
            setImmediate(quick);
            return out;
        };
        return { release: () => { release(); t.db.maybe = maybe; }, quick: quickDone };
    };
    /**
     * Every lookup of kept progress, counted while it runs. → a promise that resolves once none runs and their callers
     * have moved on (a join that waited for one is queued by then).
     */
    let lookups = 0; let idle = [];
    {
        const maybe = t.db.maybe.bind(t.db);
        t.db.maybe = async (sql, ...a) => {
            if (!/stage_saves/.test(sql)) return maybe(sql, ...a);
            lookups += 1;
            try { return await maybe(sql, ...a); } finally {
                lookups -= 1;
                if (!lookups) setImmediate(() => { if (!lookups) { const w = idle; idle = []; for (const f of w) f(); } });
            }
        };
    }
    const lookedUp = () => new Promise((r) => { if (!lookups) setImmediate(r); else idle.push(r); });
    let browser = null;
    try {
        const keys = await stage(GAME('none'));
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

        await check('!play joins at once and names the keys', async () => {
            const r = await t.call('POST', `/api/v1/robots/${keys.id}/stage/chat`, { token: live, headers: { 'X-OV-Subject': cara.subject }, body: { word: 'play', name: 'cara' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.handled, r.json.ok], [true, true]);
            assert.match(r.json.message, /^You joined Keys\. Play with !left, !a\.$/);
        });

        await check('a key pressed and let go while their join waits for their kept progress: join, down, up, in order', async () => {
            // The key-up came straight after the key-down and the game heard it first (refused), then the join, then the
            // key-down: the key stayed held.
            const { owner: o, ws } = await fresh();
            const slow = slowSaves();
            try {
                ws.send({ type: 'stage_input', id: 'd1', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'd2', input: { type: 'key', key: 'a', down: false } });
                await taken(ws, 'd3');
            } finally { slow.release(); }
            await Promise.all([result(ws, 'd1'), result(ws, 'd2')]);
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: a:down a:up mark1', 1]);
        });

        await check('held-leave-press: A down, Leave, Left down while the first join waits: join, a:down, leave, join, left:down; in', async () => {
            const { owner: o, ws } = await fresh();
            const slow = slowSaves();
            try {
                ws.send({ type: 'stage_input', id: 'h1', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'h2', input: { type: 'leave' } });
                ws.send({ type: 'stage_input', id: 'h3', input: { type: 'key', key: 'left', down: true } });
                await taken(ws, 'h4');
            } finally { slow.release(); }
            const answers = await Promise.all(['h1', 'h2', 'h3'].map((id) => result(ws, id)));
            assert.deepStrictEqual(answers.map((r) => r.ok), [true, true, true]);
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: a:down leave join: left:down mark1', 1]);
        });

        await check('held-leave-press, no Leave: A down, Left down while the join waits is one join', async () => {
            const { owner: o, ws } = await fresh();
            const slow = slowSaves();
            try {
                ws.send({ type: 'stage_input', id: 'n1', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'n2', input: { type: 'key', key: 'left', down: true } });
                await taken(ws, 'n3');
            } finally { slow.release(); }
            await Promise.all([result(ws, 'n1'), result(ws, 'n2')]);
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: a:down left:down mark1', 1]);
        });

        await check('late-up: a key or a button let go after Leave does not join them again; a fresh press does, then plays', async () => {
            const { owner: o, ws } = await fresh(BUTTONS);
            assert.strictEqual((await ask(ws, 'e0', { type: 'key', key: 'left', down: true })).ok, true);
            // Leave, and the key held through it let go before Leave's answer. A release with nothing to let go of is
            // taken quietly (no answer, as a second Leave is): the barrier, then any join it started has been queued.
            ws.send({ type: 'stage_input', id: 'e1', input: { type: 'leave' } });
            ws.send({ type: 'stage_input', id: 'e2', input: { type: 'key', key: 'left', down: false } });
            await taken(ws, 'e2b');
            assert.strictEqual((await result(ws, 'e1')).ok, true);
            await lookedUp();
            let hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: left:down leave mark1', 0]);
            // A button's release (its press before Leave) is the same.
            ws.send({ type: 'stage_input', id: 'e3', input: { type: 'button', key: 'fire', down: false } });
            await taken(ws, 'e3b');
            await lookedUp();
            hud = await mark(o, 'mark2');
            assert.deepStrictEqual([hud.log, hud.n], ['join: left:down leave mark1 mark2', 0]);
            // A fresh press is a move: it joins them, then plays.
            assert.strictEqual((await ask(ws, 'e4', { type: 'key', key: 'a', down: true })).ok, true);
            hud = await mark(o, 'mark3');
            assert.deepStrictEqual([hud.log, hud.n], ['join: left:down leave mark1 mark2 join: a:down mark3', 1]);
        });

        await check('unheld-leave: a Leave from someone the game does not hold is answered (out)', async () => {
            const { ws } = await fresh(GAME('none'), dana);
            const r = await ask(ws, 'u1', { type: 'leave' });
            assert.deepStrictEqual([r.ok, r.error], [true, undefined]);
        });

        await check('stuck-progress: a lookup that never answers is given up after 3 s; the moves behind it hear so, the Leave goes', async () => {
            const { owner: o, ws } = await fresh(GAME('none'), dana);
            assert.strictEqual((await ask(ws, 'g1', { type: 'join' })).ok, true);
            assert.deepStrictEqual(Object.values(await mark(o, 'mark1')), [1, 'join: mark1']);
            const slow = slowSaves();   // never let go before the give-up
            try {
                ws.send({ type: 'stage_input', id: 'g2', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'g3', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'g4', input: { type: 'leave' } });
                await taken(ws, 'g5');
                await mark(o, 'mark2');   // ticks went by: still waiting
                assert.strictEqual(ws.messages.some((m) => m.type === 'stage_result' && ['g2', 'g3', 'g4'].includes(m.id)), false, 'nothing answered yet');
                t.clock.offset += 3000;
                const answers = await Promise.all(['g2', 'g3', 'g4'].map((id) => result(ws, id)));
                assert.deepStrictEqual(answers.map((r) => [r.ok, r.error]), [
                    [false, 'Your progress did not load in time: try again.'], [false, 'Your progress did not load in time: try again.'], [true, undefined]]);
                const hud = await mark(o, 'mark3');
                assert.deepStrictEqual([hud.log, hud.n], ['join: mark1 mark2 leave mark3', 0], 'the join and key not played; the Leave reached the game');
            } finally { slow.release(); t.clock.offset -= 3000; }
            // Not "Busy": the next Play joins them.
            assert.strictEqual((await ask(ws, 'g6', { type: 'join' })).ok, true);
            const hud = await mark(o, 'mark4');
            assert.deepStrictEqual([hud.log, hud.n], ['join: mark1 mark2 leave mark3 join: mark4', 1]);
        });

        await check('retry-timeout-then-leave: a first join given up is out; a repeat one keeps them in, and their Leave reaches the game', async () => {
            const { owner: o, ws } = await fresh(GAME('none'), dana);
            const late = 'Your progress did not load in time: try again.';
            const giveUp = async (id) => {
                const slow = slowSaves();   // never let go before the give-up
                try {
                    ws.send({ type: 'stage_input', id, input: { type: 'join' } });
                    await taken(ws, `${id}t`);
                    t.clock.offset += 3000;
                    return await result(ws, id);
                } finally { slow.release(); t.clock.offset -= 3000; }
            };
            // A first join given up: not in on Bot either, so a Leave has nothing to do and the game hears nothing.
            const first = await giveUp('f1');
            assert.deepStrictEqual([first.ok, first.error], [false, late]);
            assert.strictEqual((await ask(ws, 'f2', { type: 'leave' })).ok, true);
            let hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1', 0], 'the given-up join brought no membership');
            // In, then a repeat Play given up: still in, and their Leave reaches the game.
            assert.strictEqual((await ask(ws, 'f3', { type: 'join' })).ok, true);
            hud = await mark(o, 'mark2');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1 join: mark2', 1]);
            const r = await giveUp('f4');
            assert.deepStrictEqual([r.ok, r.error], [false, late]);
            assert.strictEqual((await ask(ws, 'f5', { type: 'leave' })).ok, true);
            hud = await mark(o, 'mark3');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1 join: mark2 leave mark3', 0], 'the Leave reached the game');
            // In again, a repeat Play waits, Leave during its wait, then the lookup answers: join, leave, and still out.
            assert.strictEqual((await ask(ws, 'f6', { type: 'join' })).ok, true);
            const slow = slowSaves();
            try {
                ws.send({ type: 'stage_input', id: 'f7', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'f8', input: { type: 'leave' } });
                await taken(ws, 'f9');
            } finally { slow.release(); }
            const answers = await Promise.all(['f7', 'f8'].map((id) => result(ws, id)));
            assert.deepStrictEqual(answers.map((a) => a.ok), [true, true]);
            hud = await mark(o, 'mark4');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1 join: mark2 leave mark3 join: join: leave mark4', 0]);
            // Out on Bot too: another Leave is answered at once and the game hears nothing.
            assert.strictEqual((await ask(ws, 'f10', { type: 'leave' })).ok, true);
            hud = await mark(o, 'mark5');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1 join: mark2 leave mark3 join: join: leave mark4 mark5', 0]);
        });

        await check('reverse-joins: two Plays, the second\'s progress read first, then Leave: the joins in order, then out', async () => {
            const { owner: o, ws } = await fresh();
            const slow = slowSaves(1);   // the first join's lookup waits; the second's is answered at once
            try {
                ws.send({ type: 'stage_input', id: 'j1', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'j2', input: { type: 'join' } });
                await slow.quick;
                ws.send({ type: 'stage_input', id: 'j3', input: { type: 'leave' } });
                await taken(ws, 'j4');
            } finally { slow.release(); }
            const answers = await Promise.all(['j1', 'j2', 'j3'].map((id) => result(ws, id)));
            assert.deepStrictEqual(answers.map((r) => r.ok), [true, true, true]);
            // In the order they were sent: the first join's answer before the second's and before Leave's.
            const order = ws.messages.filter((m) => m.type === 'stage_result' && /^j[123]$/.test(m.id)).map((m) => m.id);
            assert.deepStrictEqual(order, ['j1', 'j2', 'j3']);
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: join: leave mark1', 0]);
        });

        await check('taken out while the join waits (Remove, Reset): the join and the moves behind it are not played', async () => {
            const { owner: o, ws, user } = await fresh();
            for (const [n, tool] of [[1, { action: 'remove', args: { player: user.subject } }], [2, { action: 'reset', args: {} }]]) {
                const slow = slowSaves();
                try {
                    ws.send({ type: 'stage_input', id: `r${n}a`, input: { type: 'join' } });
                    ws.send({ type: 'stage_input', id: `r${n}b`, input: { type: 'key', key: 'a', down: true } });
                    await taken(ws, `r${n}c`);
                    o.send({ type: 'stage_owner', id: `r${n}d`, ...tool });
                    assert.strictEqual((await result(o, `r${n}d`)).ok, true);
                } finally { slow.release(); }
                const answers = await Promise.all([`r${n}a`, `r${n}b`].map((id) => result(ws, id)));
                assert.deepStrictEqual(answers.map((r) => [r.ok, r.error]), [[false, 'You were taken out of the game.'], [false, 'You were taken out of the game.']]);
            }
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['remove reset mark1', 0]);
        });

        await check('reverse-joins, one Play: one join, in', async () => {
            const { owner: o, ws } = await fresh();
            assert.strictEqual((await ask(ws, 's1', { type: 'join' })).ok, true);
            const hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['join: mark1', 1]);
        });

        await check('a game that says nothing keeps its picker: a key first is still "Join first."', async () => {
            const plain = await stage(GAME(null));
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
                await check(`in Chrome at ${width} px: Play twice joins once, no sheet; a key held through Leave is let go before it`, async () => {
                    const robot = await stage(GAME('none'));
                    const o = await open(alex, robot);
                    const ctx = await browser.newContext();
                    const pg = await h.openPage(browser, ctx, { width, height: width < 600 ? 844 : 800 });
                    try {
                        await pg.goto(`${t.base}/stage/play/${robot.id}`, { maxMs: 10000 });
                        // Waits in the page for the DOM to say so (a MutationObserver), never a timer that polls.
                        const until = (expr, ms = 8000) => pg.evaluate(`new Promise((done) => {
                            const test = () => { try { return !!(${expr}); } catch { return false; } };
                            if (test()) return done(true);
                            const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(true); } });
                            mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
                            setTimeout(() => { mo.disconnect(); done(test()); }, ${ms});
                        })`, ms + 2000);
                        const chip = (text) => `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === ${JSON.stringify(text)})`;
                        const play = chip('Play Keys');
                        assert.ok(await until(`${play}`), 'the page shows Play Keys');
                        // Two clicks before any answer: one join.
                        await pg.evaluate(`(() => { const b = ${play}; b.click(); b.click(); })()`);
                        assert.ok(await until(`!${play}`), 'Play is gone: they are playing');
                        assert.strictEqual(await pg.evaluate(`!!document.querySelector('.stage-picker')`), false, 'no picker sheet opened');
                        let hud = await mark(o, 'markA');
                        assert.deepStrictEqual([hud.log, hud.n], ['join: markA', 1]);
                        // Left held, then Leave (on a phone in the You chip's sheet), then Left let go before Leave's answer.
                        await pg.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowLeft', bubbles: true }))`);
                        await logHas(o, / left:down$/);
                        const leave = width < 600 ? `[...document.querySelectorAll('.stage-sheet .stage-chip')].find((b) => b.textContent === 'Leave the game')` : chip('Leave');
                        if (width < 600) {
                            assert.ok(await until(`document.querySelector('.stage-me')`), 'the You chip is there');
                            await pg.evaluate(`document.querySelector('.stage-me').click()`);
                        }
                        assert.ok(await until(`${leave}`), 'Leave is there');
                        await pg.evaluate(`(() => { ${leave}.click(); document.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowLeft', bubbles: true })); })()`);
                        assert.ok(await until(`${play}`), 'Play is back: they left');
                        hud = await mark(o, 'markB');
                        assert.deepStrictEqual([hud.log, hud.n], ['join: markA left:down left:up leave markB', 0]);
                        assert.ok(await pg.evaluate(`!!${play}`), 'still out after the game heard it all');
                        assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                    } finally { await pg.close(); await ctx.dispose(); }
                });
            }
            await check('in Chrome at 1280 px (press-during-leave): a key pressed while Leave waits is not sent; a refused Leave plays on', async () => {
                // Left held, Leave, then a fresh Left press before Leave's answer and its release after: the press joined
                // them again behind the Leave (join, left:down in the game) while the answer showed Play and the release
                // was dropped. Now the page sends nothing new until Leave is answered. The owner's clear empties the log
                // (a HUD value is cut at 60 characters).
                const robot = await stage(GAME('none').replace('owner(world, action) { world.log.push(action); }',
                    "owner(world, action) { if (action === 'clear') world.log = []; else world.log.push(action); }"));
                const o = await open(alex, robot);
                const ctx = await browser.newContext();
                const pg = await h.openPage(browser, ctx, { width: 1280, height: 800 });
                try {
                    await pg.goto(`${t.base}/stage/play/${robot.id}`, { maxMs: 10000 });
                    const until = (expr, ms = 8000) => pg.evaluate(`new Promise((done) => {
                        const test = () => { try { return !!(${expr}); } catch { return false; } };
                        if (test()) return done(true);
                        const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(true); } });
                        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
                        setTimeout(() => { mo.disconnect(); done(test()); }, ${ms});
                    })`, ms + 2000);
                    const chip = (text) => `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === ${JSON.stringify(text)})`;
                    const press = (type) => `document.dispatchEvent(new KeyboardEvent('${type}', { code: 'ArrowLeft', bubbles: true }))`;
                    assert.ok(await until(chip('Play Keys')), 'the page shows Play Keys');
                    await pg.evaluate(`${chip('Play Keys')}.click()`);
                    assert.ok(await until(chip('Leave')), 'playing: Leave shows');
                    await pg.evaluate(press('keydown'));
                    await logHas(o, / left:down$/);
                    // Leave, and in the same task (before any answer can land) a fresh press of Left.
                    await pg.evaluate(`(() => { ${chip('Leave')}.click(); ${press('keyup')}; ${press('keydown')}; })()`);
                    assert.ok(await until(chip('Play Keys')), 'Play is back: they left');
                    await pg.evaluate(press('keyup'));
                    let hud = await mark(o, 'markB');
                    assert.deepStrictEqual([hud.log, hud.n], ['join: left:down left:up leave markB', 0], 'page and game both out, no key held');
                    assert.strictEqual(await pg.evaluate('window.OVStage._state().playing'), false);
                    o.send({ type: 'stage_owner', id: 'clear', action: 'clear' });
                    await result(o, 'clear');
                    // Play again: a fresh press and its release both reach the game.
                    await pg.evaluate(`${chip('Play Keys')}.click()`);
                    assert.ok(await until(chip('Leave')), 'playing again');
                    await pg.evaluate(`(() => { ${press('keydown')}; ${press('keyup')}; })()`);
                    hud = await mark(o, 'markC');
                    assert.deepStrictEqual([hud.log, hud.n], ['join: left:down left:up markC', 1]);
                    o.send({ type: 'stage_owner', id: 'clear2', action: 'clear' });
                    await result(o, 'clear2');
                    // A Leave refused (Bot said busy; the message is held back here and the refusal handed in): moves go again.
                    await pg.evaluate(`(() => {
                        const real = WebSocket.prototype.send;
                        WebSocket.prototype.send = function (d) {
                            const m = JSON.parse(d);
                            if (m.type === 'stage_input' && m.input && m.input.type === 'leave') { WebSocket.prototype.send = real; window.__leave = m.id; return; }
                            return real.call(this, d);
                        };
                        ${chip('Leave')}.click();
                        ${press('keydown')};
                    })()`);
                    assert.ok(await pg.evaluate('!!window.__leave'), 'Leave was sent (and held back)');
                    await pg.evaluate(`window.OVStage.onFrame({ type: 'stage_result', id: window.__leave, ok: false, error: 'Busy: try again in a moment.' })`);
                    assert.ok(await pg.evaluate(`!!${chip('Leave')} && window.OVStage._state().playing`), 'still playing after the refusal');
                    await pg.evaluate(`(() => { ${press('keyup')}; ${press('keydown')}; ${press('keyup')}; })()`);
                    hud = await mark(o, 'markD');
                    assert.deepStrictEqual([hud.log, hud.n], ['left:down left:up markD', 1], 'the press during the refused Leave was not sent; the next one was');
                    assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                } finally { await pg.close(); await ctx.dispose(); }
            });
            await check('in Chrome at 1280 px (delayed-leave, stray-tap): a press 4999, 5000 or 5001 ms into a Leave that waits is not sent', async () => {
                // The Leave's answer is held back in the page (it reached Bot, which took them out); the page's clock is
                // put on, a fresh Left press made, then the answer handed in. The press at 5000 ms went out and joined
                // them again with Left held, the page showed Play and kept Left as held. A tap on the picture before
                // Play joined them too.
                const robot = await stage(GAME('none').replace('owner(world, action) { world.log.push(action); }',
                    "owner(world, action) { if (action === 'clear') world.log = []; else world.log.push(action); }"), dana);
                const o = await open(dana, robot);
                const ctx = await browser.newContext();
                const pg = await h.openPage(browser, ctx, { width: 1280, height: 800 });
                try {
                    await pg.goto(`${t.base}/stage/play/${robot.id}`, { maxMs: 10000 });
                    const until = (expr, ms = 8000) => pg.evaluate(`new Promise((done) => {
                        const test = () => { try { return !!(${expr}); } catch { return false; } };
                        if (test()) return done(true);
                        const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(true); } });
                        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
                        setTimeout(() => { mo.disconnect(); done(test()); }, ${ms});
                    })`, ms + 2000);
                    const chip = (text) => `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === ${JSON.stringify(text)})`;
                    const press = (type) => `document.dispatchEvent(new KeyboardEvent('${type}', { code: 'ArrowLeft', bubbles: true }))`;
                    const clear = async (id) => { o.send({ type: 'stage_owner', id, action: 'clear' }); await result(o, id); };
                    assert.ok(await until(chip('Play Keys')), 'the page shows Play Keys');
                    let hud;
                    for (const d of [4999, 5000, 5001]) {
                        await pg.evaluate(`${chip('Play Keys')}.click()`);
                        assert.ok(await until(chip('Leave')), `${d}: playing`);
                        await pg.evaluate(`(() => {
                            const real = window.OVStage.onFrame;
                            window.OVStage.onFrame = (m) => { if (m.type === 'stage_result' && !window.__heldLeave) { window.__heldLeave = m; return; } real(m); };
                            window.__deliver = () => { window.OVStage.onFrame = real; real(window.__heldLeave); window.__heldLeave = null; };
                            // The page's clock stands still from the Leave, so the press below is exactly d ms after it.
                            window.__now = Date.now; const t0 = Date.now(); window.__t0 = t0; Date.now = () => t0;
                            ${chip('Leave')}.click();
                        })()`);
                        assert.ok(await until('window.__heldLeave'), `${d}: Leave was answered (and held back)`);
                        await pg.evaluate(`(() => { Date.now = () => window.__t0 + ${d}; ${press('keydown')}; Date.now = window.__now; })()`);
                        await pg.evaluate('window.__deliver()');
                        assert.ok(await until(chip('Play Keys')), `${d}: Play is back`);
                        await pg.evaluate(press('keyup'));
                        hud = await mark(o, `markL${d}`);
                        assert.deepStrictEqual([hud.log, hud.n], [`join: leave markL${d}`, 0], `${d}: out in the game, no key held`);
                        assert.strictEqual(await pg.evaluate('window.OVStage._state().playing'), false);
                        // Play again: a press and its release both reach the game (Left is not left held in the page).
                        await clear(`clearA${d}`);
                        await pg.evaluate(`${chip('Play Keys')}.click()`);
                        assert.ok(await until(chip('Leave')), `${d}: playing again`);
                        await pg.evaluate(`(() => { ${press('keydown')}; ${press('keyup')}; })()`);
                        hud = await mark(o, `markP${d}`);
                        assert.deepStrictEqual([hud.log, hud.n], [`join: left:down left:up markP${d}`, 1]);
                        await pg.evaluate(`${chip('Leave')}.click()`);
                        assert.ok(await until(chip('Play Keys')), `${d}: out again`);
                        await clear(`clearB${d}`);
                    }
                    // stray-tap: a tap in the middle of the picture, not playing.
                    await pg.evaluate(`(() => {
                        const c = document.querySelector('.stage-canvas'); const r = c.getBoundingClientRect();
                        c.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true, cancelable: true }));
                    })()`);
                    hud = await mark(o, 'markT');
                    assert.deepStrictEqual([hud.log, hud.n], ['markT', 0], 'a tap does not join');
                    assert.ok(await pg.evaluate(`!!${chip('Play Keys')} && !window.OVStage._state().playing`), 'still not playing');
                    assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                } finally { await pg.close(); await ctx.dispose(); }
            });
            await check('in Chrome at 1280 px: a Leave lost with its socket settles on the new socket\'s frame; moves go again', async () => {
                // The Leave never reaches Bot (held back here) and the socket closes: its answer can never come. The page
                // reconnects, Bot's frame says they are out, and Play, a press and its release all go.
                const robot = await stage(GAME('none'), dana);
                const o = await open(dana, robot);
                const ctx = await browser.newContext();
                const pg = await h.openPage(browser, ctx, { width: 1280, height: 800 });
                try {
                    await pg.goto(`${t.base}/stage/play/${robot.id}`, { maxMs: 10000 });
                    const until = (expr, ms = 8000) => pg.evaluate(`new Promise((done) => {
                        const test = () => { try { return !!(${expr}); } catch { return false; } };
                        if (test()) return done(true);
                        const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(true); } });
                        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
                        setTimeout(() => { mo.disconnect(); done(test()); }, ${ms});
                    })`, ms + 2000);
                    const chip = (text) => `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === ${JSON.stringify(text)})`;
                    const press = (type) => `document.dispatchEvent(new KeyboardEvent('${type}', { code: 'ArrowLeft', bubbles: true }))`;
                    assert.ok(await until(chip('Play Keys')), 'the page shows Play Keys');
                    await pg.evaluate(`${chip('Play Keys')}.click()`);
                    assert.ok(await until(chip('Leave')), 'playing');
                    assert.deepStrictEqual(Object.values(await mark(o, 'markA')), [1, 'join: markA']);
                    await pg.evaluate(`(() => {
                        const real = WebSocket.prototype.send;
                        WebSocket.prototype.send = function (d) {
                            const m = JSON.parse(d);
                            if (m.type === 'stage_input' && m.input && m.input.type === 'leave') { WebSocket.prototype.send = real; window.__sock = this; return; }
                            return real.call(this, d);
                        };
                        ${chip('Leave')}.click();
                    })()`);
                    assert.ok(await pg.evaluate('!!window.__sock'), 'Leave was held back');
                    await pg.evaluate('window.__sock.close()');
                    assert.ok(await until(chip('Play Keys')), 'the new socket\'s frame: out, Play shows');
                    await pg.evaluate(`${chip('Play Keys')}.click()`);
                    assert.ok(await until(chip('Leave')), 'playing again');
                    await pg.evaluate(`(() => { ${press('keydown')}; ${press('keyup')}; })()`);
                    const hud = await mark(o, 'markB');
                    assert.match(hud.log, /^join: markA leave join: left:down left:up markB$/);
                    assert.strictEqual(hud.n, 1);
                } finally { await pg.close(); await ctx.dispose(); }
            });
            await check('in Chrome: Play waits for a lost answer 5 s at most; a join\'s yes that lands after Leave no longer says playing', async () => {
                // The join's answer is held back in the page (a dropped connection lost it): Play again sends nothing,
                // and with the clock 6 s on it joins again. Leave, answered; then the first join's yes lands.
                const robot = await stage(GAME('none'));
                const o = await open(alex, robot);
                const ctx = await browser.newContext();
                const pg = await h.openPage(browser, ctx, { width: 1280, height: 800 });
                try {
                    await pg.goto(`${t.base}/stage/play/${robot.id}`, { maxMs: 10000 });
                    const until = (expr, ms = 8000) => pg.evaluate(`new Promise((done) => {
                        const test = () => { try { return !!(${expr}); } catch { return false; } };
                        if (test()) return done(true);
                        const mo = new MutationObserver(() => { if (test()) { mo.disconnect(); done(true); } });
                        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
                        setTimeout(() => { mo.disconnect(); done(test()); }, ${ms});
                    })`, ms + 2000);
                    const chip = (text) => `[...document.querySelectorAll('.stage-chip')].find((b) => b.textContent === ${JSON.stringify(text)})`;
                    assert.ok(await until(chip('Play Keys')), 'the page shows Play Keys');
                    await pg.evaluate(`(() => {
                        const real = window.OVStage.onFrame;
                        window.OVStage.onFrame = (m) => { if (!window.__heldJoin && m.type === 'stage_result') { window.__heldJoin = m; return; } real(m); };
                        window.__deliver = () => real(window.__heldJoin);
                        ${chip('Play Keys')}.click();
                    })()`);
                    assert.ok(await until('window.__heldJoin'), 'the join was answered (and held back here)');
                    await pg.evaluate(`${chip('Play Keys')}.click()`);
                    assert.deepStrictEqual(Object.values(await mark(o, 'markA')), [1, 'join: markA'], 'one join: Play again waited');
                    await pg.evaluate(`(() => { const real = Date.now; Date.now = () => real() + 6000; ${chip('Play Keys')}.click(); })()`);
                    assert.ok(await until(chip('Leave')), 'the second join was answered: Leave shows');
                    assert.deepStrictEqual(Object.values(await mark(o, 'markA2')), [1, 'join: markA join: markA2']);
                    await pg.evaluate(`${chip('Leave')}.click()`);
                    assert.ok(await until(chip('Play Keys')), 'Play is back: they left');
                    const after = await pg.evaluate(`(() => { window.__deliver(); return { play: !!${chip('Play Keys')}, playing: window.OVStage._state().playing }; })()`);
                    assert.deepStrictEqual(after, { play: true, playing: false }, 'the late yes is forgotten');
                    const hud = await mark(o, 'markB');
                    assert.deepStrictEqual([hud.log, hud.n], ['join: markA join: markA2 leave markB', 0]);
                } finally { await pg.close(); await ctx.dispose(); }
            });
        }
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
