'use strict';
/**
 * After FAIL_LIMIT failed turns in a row, fail() stops the game but leaves it in place. A join still waiting for
 * the player's kept progress, the moves held behind it, and the moves already queued must still be answered:
 * no tick runs any more to play or time them out, so without an answer the player stays "Busy" for good.
 *
 * Driven directly against createStageGames with a fake worker, so the last failed step can be held open while
 * the join waits and the moves queue — the exact moment the fault was in.
 *
 *   node test/stage-failed-game-answers-waiting-join-and-queued-moves.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/app');
const { createStageGames, FAIL_LIMIT } = require('../server/stage/games');

const META = { name: 'Boom', tick_hz: 20, input: { tap: false, keys: ['a'] } };
const STOPPED_JOIN = 'The game stopped while you were joining: press Play again.';
const STOPPED = 'The game stopped: press Play again.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A worker that says nothing until the test answers a message (or `auto` is set, for a clean close). */
class FakeWorker {
    constructor() {
        FakeWorker.last = this;
        this.handlers = {};
        this.sent = [];
        this.answered = new Set();
        this.auto = false;
    }

    on(ev, fn) { this.handlers[ev] = [...(this.handlers[ev] || []), fn]; }
    unref() {}
    terminate() { return Promise.resolve(); }
    emit(m) { for (const fn of this.handlers.message || []) fn(m); }
    answer(m, fields) { this.answered.add(m.id); this.emit({ id: m.id, ...fields }); }
    postMessage(m) {
        this.sent.push(m);
        if (!this.auto || m.type === 'drop') return;
        queueMicrotask(() => {
            if (m.type === 'load') this.answer(m, { ok: true, meta: META });
            else if (m.type === 'step') this.answer(m, { view: { sprites: [], hud: {} }, replies: [], errors: [] });
        });
    }

    pending(type) { return this.sent.filter((m) => m.type === type && !this.answered.has(m.id)); }
}

(async () => {
    let releaseSave;
    const saveGate = new Promise((r) => { releaseSave = r; });
    const element = { id: 'el1', kind: 'game', enabled: true, visible: 'everyone', revision: 1, name: 'Boom', code: 'module.exports = {};', props: {} };
    const store = {
        list: async () => [element],
        world: async () => null,
        save: async () => { await saveGate; return null; },   // kept progress that has not answered yet
        putSaves: async () => {},
        putWorld: async () => {},
        update: async () => {},
    };
    const conn = { id: 'c1' };
    const owner = { robotId: 'robot1', playerId: null, name: 'Owner', guest: false, role: 'owner', signedIn: true };
    const hub = { subscribers: () => [conn], viewerOf: () => owner, send() {} };
    const games = createStageGames({ store, hub, log: { warn() {}, info() {}, log() {}, error() {} }, WorkerImpl: FakeWorker });
    const until = async (fn, what) => {
        const began = Date.now();
        while (!fn()) {
            if (Date.now() - began > 8000) throw new Error(`timed out waiting for ${what}`);
            await sleep(5);
        }
    };
    const rec = () => { const a = []; return { a, reply: (r) => a.push(r) }; };
    try {
        await check('a game stopped after repeated failed turns answers its waiting join, the move behind it, and queued moves', async () => {
            const attaching = games.attach('robot1');
            await until(() => FakeWorker.last && FakeWorker.last.pending('load').length, 'the game to load');
            const worker = FakeWorker.last;
            worker.answer(worker.pending('load')[0], { ok: true, meta: META });
            await attaching;
            const nextStep = async () => { await until(() => worker.pending('step').length, 'a step'); return worker.pending('step')[0]; };
            for (let i = 0; i < FAIL_LIMIT - 1; i++) worker.answer(await nextStep(), { error: 'view blew up' });
            const last = await nextStep();   // the step that stops the game is now in flight, unanswered

            // While that last step runs: a signed-in join waits for kept progress that never answers, a key waits
            // behind it, and an anon's join and key sit in the game's queue.
            const joiner = { robotId: 'robot1', playerId: 'usr_join', name: 'Joiner', guest: false, role: 'viewer', signedIn: true, conn };
            const anon = { robotId: 'robot1', playerId: 'guest_anon', name: 'Anon', guest: true, role: 'viewer', signedIn: false, conn };
            const j = rec(); const k = rec(); const aj = rec(); const ak = rec();
            assert.strictEqual(games.input(joiner, { input: { type: 'join' } }, j.reply).pending, true);
            assert.strictEqual(games.input(joiner, { input: { type: 'key', key: 'a', down: true } }, k.reply).pending, true);
            assert.strictEqual(games.input(anon, { input: { type: 'join' } }, aj.reply).pending, true);
            assert.strictEqual(games.input(anon, { input: { type: 'key', key: 'a', down: true } }, ak.reply).pending, true);

            worker.answer(last, { error: 'view blew up' });   // the FAIL_LIMIT-th failure in a row
            await sleep(50);
            assert.deepStrictEqual(j.a, [{ ok: false, error: STOPPED_JOIN }], 'the waiting join is answered');
            assert.deepStrictEqual(k.a, [{ ok: false, error: STOPPED_JOIN }], 'the move held behind the join is answered');
            assert.deepStrictEqual(aj.a, [{ ok: false, error: STOPPED }], 'the queued join is answered');
            assert.deepStrictEqual(ak.a, [{ ok: false, error: STOPPED }], 'the queued move is answered');

            const run = games.running('robot1');
            assert.strictEqual(run.running, false);
            assert.match(run.error, new RegExp(`stopped after ${FAIL_LIMIT} failed turns`));
            assert.deepStrictEqual(games.input(anon, { input: { type: 'key', key: 'a', down: true } }, () => {}),
                { ok: false, error: 'There is no game running here.' });

            releaseSave();   // the lookup finally answers: nobody is answered twice
            await sleep(50);
            assert.deepStrictEqual([j.a.length, k.a.length, aj.a.length, ak.a.length], [1, 1, 1, 1]);
        });
    } finally {
        if (FakeWorker.last) FakeWorker.last.auto = true;
        await games.close().catch(() => {});
        done();
    }
})();
