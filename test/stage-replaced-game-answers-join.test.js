'use strict';
/**
 * A join that waits for the player's kept progress is answered when the game it waits for is replaced or stops
 * (someone presses Play while the owner saves the game). What the join holds is not queued in the game that went:
 * nothing would play it and its answers would never come, so the join and every move held behind it hear so, and
 * the game that replaced it hears nothing of theirs.
 *
 * Only a signed-in person waits for kept progress (an anon joins at once, without a lookup), so this is played on
 * the control socket a signed-in person's page uses.
 *
 *   node test/stage-replaced-game-answers-join.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const STOPPED = 'The game stopped while you were joining: press Play again.';
const GAME = `module.exports = {
  meta: { name: 'Keys', input: { tap: false, keys: ['left', 'a'] } },
  init(world) { world.in = {}; world.log = []; },
  join(world, player) { world.in[player.id] = true; world.log.push('join'); },
  leave(world, player) { delete world.in[player.id]; world.log.push('leave'); },
  input(world, player, input) { if (input.type === 'key') world.log.push(input.key + (input.down ? ':down' : ':up')); },
  owner(world, action) { world.log.push(action); },
  tick() {},
  view(world) { return { sprites: [], hud: { n: Object.keys(world.in).length, log: world.log.join(' ') } }; },
};`;
const SAVED = `${GAME}\n// saved again`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    // A second owner: a robot and its game are two of an owner's 30 manage calls a minute.
    const dana = t.network.newUser('dana');
    const socks = [];
    let robots = 0;
    /** A robot with a game element of its own (the owner may then save or remove it). → { robot, el } */
    const stage = async (by) => {
        const { robot } = await t.robot(by, { name: `Keys ${++robots}`, profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: by, body: { kind: 'game', code: GAME } });
        assert.strictEqual(made.status, 201, made.text);
        return { robot, el: made.json.element.id };
    };
    const open = async (u, robot) => {
        const s = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(u)}` } });
        socks.push(s);
        s.send({ type: 'join', robot_id: robot.id });
        await s.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 8000);
        return s;
    };
    /** A game of its own, with the owner's page open on it (so it keeps running) and a signed-in player's. */
    const fresh = async (by) => {
        const { robot, el } = await stage(by);
        const owner = await open(by, robot);
        const user = t.network.newUser(`p${robots}`);
        const ws = await open(user, robot);
        return { robot, el, owner, ws, user };
    };
    const result = (s, id, ms = 8000) => s.waitFor((m) => m.type === 'stage_result' && m.id === id, ms);
    const ask = async (s, id, input) => { s.send({ type: 'stage_input', id, input }); return result(s, id); };
    const logHas = (s, re) => s.waitFor((m) => m.type === 'stage_view' && m.view && m.view.hud && re.test(String(m.view.hud.log || '')), 8000);
    /** The owner's mark: when the game logs it, every move sent before it has reached the game. → that view's hud. */
    const mark = async (owner, name) => {
        owner.send({ type: 'stage_owner', id: name, action: name });
        await result(owner, name);
        return (await logHas(owner, new RegExp(`(?:^| )${name}$`))).view.hud;
    };
    /** The player's own messages before this one were taken in: a tool they may not use is refused at once. */
    const taken = async (s, id) => { s.send({ type: 'stage_owner', id, action: 'food' }); await result(s, id); };
    /** A slow database: every lookup of kept progress (stage_saves) waits until let go. */
    const slowSaves = () => {
        let release; const gate = new Promise((r) => { release = r; });
        const maybe = t.db.maybe;
        t.db.maybe = async (sql, ...a) => {
            if (!/stage_saves/.test(sql)) return maybe(sql, ...a);
            await gate;
            return maybe(sql, ...a);
        };
        return { release: () => { release(); t.db.maybe = maybe; } };
    };
    /** The owner saves the game (new code: a new revision, so the running game is replaced). A busy machine can run
     *  the sandbox check out of time before anything is saved; that answer is tried again. */
    const save = async (robot, el, by) => {
        let r;
        for (let i = 0; i < 3; i++) {
            r = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${el}`, { user: by, body: { code: SAVED } });
            if (r.status !== 422 || !/no answer in time/.test(r.text)) break;
        }
        return r;
    };
    try {
        await check('the owner saves the game while a join waits: the join and the move behind it are answered; the new game hears nothing', async () => {
            const { robot, el, owner: o, ws } = await fresh(alex);
            const slow = slowSaves();
            let saved;
            try {
                ws.send({ type: 'stage_input', id: 'j1', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'k1', input: { type: 'key', key: 'a', down: true } });
                await taken(ws, 't1');   // both are in, held behind the join that waits for their kept progress
                saved = await save(robot, el, alex);
            } finally { slow.release(); }
            assert.strictEqual(saved.status, 200, saved.text);
            const answers = await Promise.all([result(ws, 'j1'), result(ws, 'k1')]);
            assert.deepStrictEqual(answers.map((r) => [r.ok, r.error]), [[false, STOPPED], [false, STOPPED]]);
            let hud = await mark(o, 'mark1');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1', 0], 'the join that waited never reached the game that replaced it');
            // Play again: the new game joins them.
            assert.strictEqual((await ask(ws, 'j2', { type: 'join' })).ok, true);
            hud = await mark(o, 'mark2');
            assert.deepStrictEqual([hud.log, hud.n], ['mark1 join mark2', 1]);
        });

        await check('the game element is removed while a join waits: the join and the move behind it are answered', async () => {
            const { robot, el, ws } = await fresh(dana);
            const slow = slowSaves();
            let gone;
            try {
                ws.send({ type: 'stage_input', id: 'j1', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'k1', input: { type: 'key', key: 'a', down: true } });
                await taken(ws, 't1');
                gone = await t.call('DELETE', `/api/v1/robots/${robot.id}/stage/elements/${el}`, { user: dana });
            } finally { slow.release(); }
            assert.strictEqual(gone.status, 204, gone.text);
            const answers = await Promise.all([result(ws, 'j1'), result(ws, 'k1')]);
            assert.deepStrictEqual(answers.map((r) => [r.ok, r.error]), [[false, STOPPED], [false, STOPPED]]);
            const r = await ask(ws, 'j2', { type: 'join' });
            assert.deepStrictEqual([r.ok, r.error], [false, 'There is no game running here.']);
        });

        await check('a lookup that never answers: a join and a Leave behind it are answered when the game is replaced', async () => {
            const { robot, el, ws } = await fresh(dana);
            const slow = slowSaves();   // never let go before the game is replaced
            try {
                ws.send({ type: 'stage_input', id: 'j1', input: { type: 'join' } });
                ws.send({ type: 'stage_input', id: 'k1', input: { type: 'key', key: 'a', down: true } });
                ws.send({ type: 'stage_input', id: 'l1', input: { type: 'leave' } });
                await taken(ws, 't1');
                const saved = await save(robot, el, dana);
                assert.strictEqual(saved.status, 200, saved.text);
                // Answered while their lookup is still out: nothing times a replaced game's waiters out any more.
                const answers = await Promise.all([result(ws, 'j1'), result(ws, 'k1'), result(ws, 'l1')]);
                assert.deepStrictEqual(answers.map((r) => [r.ok, r.error]), [[false, STOPPED], [false, STOPPED], [true, undefined]]);
            } finally { slow.release(); }
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
