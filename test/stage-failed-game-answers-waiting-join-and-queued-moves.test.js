'use strict';
/**
 * After FAIL_LIMIT failed turns in a row, fail() stops the game but leaves it in place. A join still waiting for
 * the player's kept progress, the moves held behind it, and the moves already queued must still be answered:
 * no tick runs any more to play or time them out, so without an answer the player stays "Busy" for good.
 *
 * The owner's Reset (or a Mod's Remove) takes those waiting joins out of the game's list: they must be answered
 * "taken out" at once, not only when their lookup finally answers, since nothing else can let them go any more
 * (neither the last failed turn nor a tick's time-out sees them).
 *
 * Driven directly against createStageGames with a fake worker, so the last failed step can be held open while
 * the join waits and the moves queue — the exact moment the fault was in. No sleeps: each step waits for the
 * worker's message or the reply it expects, within a bound that fails the check.
 *
 *   node test/stage-failed-game-answers-waiting-join-and-queued-moves.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/app');
const { createStageGames, FAIL_LIMIT } = require('../server/stage/games');

const META = { name: 'Boom', tick_hz: 20, input: { tap: false, keys: ['a'] } };
const STOPPED_JOIN = 'The game stopped while you were joining: press Play again.';
const STOPPED = 'The game stopped: press Play again.';
const TAKEN_OUT = 'You were taken out of the game.';
const WITHIN_MS = 2000;
/** Lets every promise already settled run its callbacks (a macrotask turn: no time passes). */
const flush = () => new Promise((r) => setImmediate(r));

/** Rejects if `p` has not settled in WITHIN_MS: a reply that never comes fails the check instead of hanging. */
function within(p, what) {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer for ${what}`)), WITHIN_MS); });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A worker that says nothing until the test answers a message (or `auto` is set: every step goes well). */
class FakeWorker {
    constructor() {
        FakeWorker.last = this;
        this.handlers = {};
        this.sent = [];
        this.answered = new Set();
        this.waiters = [];
        this.auto = false;
    }

    on(ev, fn) { this.handlers[ev] = [...(this.handlers[ev] || []), fn]; }
    unref() {}
    terminate() { return Promise.resolve(); }
    emit(m) { for (const fn of this.handlers.message || []) fn(m); }
    answer(m, fields) { this.answered.add(m.id); this.emit({ id: m.id, ...fields }); }
    postMessage(m) {
        this.sent.push(m);
        if (m.type === 'load' && FakeWorker.onLoad) { FakeWorker.onLoad(m); FakeWorker.onLoad = null; }
        if (this.auto && m.type !== 'drop') {
            queueMicrotask(() => {
                if (m.type === 'load') this.answer(m, { ok: true, meta: META });
                else if (m.type === 'step') this.answer(m, { view: { sprites: [], hud: {} }, replies: [], errors: [] });
            });
            return;
        }
        for (const w of this.waiters.splice(0)) if (w.type === m.type) w.resolve(m); else this.waiters.push(w);
    }

    pending(type) { return this.sent.filter((m) => m.type === type && !this.answered.has(m.id)); }
    /** The first unanswered message of that type, now or when it is sent. */
    next(type) {
        const now = this.pending(type)[0];
        if (now) return Promise.resolve(now);
        return within(new Promise((resolve) => this.waiters.push({ type, resolve })), `a ${type} message`);
    }
}

/** A reply recorder: `a` holds every answer, `first` settles on the first. */
const rec = () => {
    const a = []; let got;
    const first = new Promise((r) => { got = r; });
    return { a, first, reply: (r) => { a.push(r); got(r); } };
};

/** Settles on the next game's load message (setup() arms it before the game is attached). */
function armLoad() { FakeWorker.loaded = new Promise((r) => { FakeWorker.onLoad = r; }); }

/** A fresh game whose kept-progress lookup (store.save) does not answer until releaseSave(). */
function setup() {
    armLoad();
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
    // A clock that stands still: a join's lookup is never timed out by a tick (lateWaits), so only what is under
    // test can answer it.
    const games = createStageGames({ store, hub, now: () => 1e12, log: { warn() {}, info() {}, log() {}, error() {} }, WorkerImpl: FakeWorker });
    const joiner = { robotId: 'robot1', playerId: 'usr_join', name: 'Joiner', guest: false, role: 'viewer', signedIn: true, conn };
    const anon = { robotId: 'robot1', playerId: 'guest_anon', name: 'Anon', guest: true, role: 'viewer', signedIn: false, conn };
    return { games, owner, joiner, anon, releaseSave: () => releaseSave() };
}

/** Loads the game and fails FAIL_LIMIT - 1 turns: the step that stops the game is returned, in flight, unanswered. */
async function upToLastTurn(games) {
    const attaching = games.attach('robot1');
    const load = await within(FakeWorker.loaded, 'the game to load');
    const worker = FakeWorker.last;
    worker.answer(load, { ok: true, meta: META });
    await attaching;
    for (let i = 0; i < FAIL_LIMIT - 1; i++) worker.answer(await worker.next('step'), { error: 'view blew up' });
    return { worker, last: await worker.next('step') };
}

/** A signed-in join waiting for kept progress, a key held behind it, and an anon's join and key in the queue. */
function queueUp(s) {
    const j = rec(); const k = rec(); const aj = rec(); const ak = rec();
    assert.strictEqual(s.games.input(s.joiner, { input: { type: 'join' } }, j.reply).pending, true);
    assert.strictEqual(s.games.input(s.joiner, { input: { type: 'key', key: 'a', down: true } }, k.reply).pending, true);
    assert.strictEqual(s.games.input(s.anon, { input: { type: 'join' } }, aj.reply).pending, true);
    assert.strictEqual(s.games.input(s.anon, { input: { type: 'key', key: 'a', down: true } }, ak.reply).pending, true);
    return { j, k, aj, ak };
}

async function closeGames(games) {
    if (FakeWorker.last) FakeWorker.last.auto = true;
    await games.close().catch(() => {});
    FakeWorker.last = null;
}

(async () => {
    await check('stage-failed-game::no-reset: a game stopped after repeated failed turns answers its waiting join, the move behind it, and queued moves', async () => {
        const s = setup();
        try {
            const { worker, last } = await upToLastTurn(s.games);
            const { j, k, aj, ak } = queueUp(s);

            worker.answer(last, { error: 'view blew up' });   // the FAIL_LIMIT-th failure in a row
            await within(Promise.all([j.first, k.first, aj.first, ak.first]), 'every waiting player');
            assert.deepStrictEqual(j.a, [{ ok: false, error: STOPPED_JOIN }], 'the waiting join is answered');
            assert.deepStrictEqual(k.a, [{ ok: false, error: STOPPED_JOIN }], 'the move held behind the join is answered');
            assert.deepStrictEqual(aj.a, [{ ok: false, error: STOPPED }], 'the queued join is answered');
            assert.deepStrictEqual(ak.a, [{ ok: false, error: STOPPED }], 'the queued move is answered');

            const run = s.games.running('robot1');
            assert.strictEqual(run.running, false);
            assert.match(run.error, new RegExp(`stopped after ${FAIL_LIMIT} failed turns`));
            assert.deepStrictEqual(s.games.input(s.anon, { input: { type: 'key', key: 'a', down: true } }, () => {}),
                { ok: false, error: 'There is no game running here.' });

            s.releaseSave();   // the lookup finally answers: nobody is answered twice
            await flush(); await flush();
            assert.deepStrictEqual([j.a.length, k.a.length, aj.a.length, ak.a.length], [1, 1, 1, 1]);
        } finally { await closeGames(s.games); }
    });

    await check('stage-failed-game::reset-during-last-turn: the owner\'s Reset while the last failed turn runs answers the waiting join and the move behind it before their lookup answers', async () => {
        const s = setup();
        try {
            const { worker, last } = await upToLastTurn(s.games);
            const { j, k, aj, ak } = queueUp(s);
            const r = rec();
            assert.strictEqual(s.games.owner(s.owner, { action: 'reset' }, r.reply).pending, true);

            worker.answer(last, { error: 'view blew up' });   // the FAIL_LIMIT-th failure in a row; the save stays closed
            await within(Promise.all([j.first, k.first]), 'the join the Reset took out and the move behind it');
            assert.deepStrictEqual(j.a, [{ ok: false, error: TAKEN_OUT }], 'the join the Reset took out is answered');
            assert.deepStrictEqual(k.a, [{ ok: false, error: TAKEN_OUT }], 'the move held behind it is answered');
            await within(Promise.all([aj.first, ak.first, r.first]), 'the queued calls');
            assert.deepStrictEqual(aj.a, [{ ok: false, error: STOPPED }], 'the queued join is answered');
            assert.deepStrictEqual(ak.a, [{ ok: false, error: STOPPED }], 'the queued move is answered');
            assert.deepStrictEqual(r.a, [{ ok: false, error: STOPPED }], 'the Reset itself, never played, is answered');
            assert.strictEqual(s.games.running('robot1').running, false);

            s.releaseSave();   // release save late → no duplicates
            await flush(); await flush();
            assert.deepStrictEqual([j.a.length, k.a.length, aj.a.length, ak.a.length, r.a.length], [1, 1, 1, 1, 1]);
        } finally { await closeGames(s.games); }
    });

    await check('stage-failed-game::reset-after-stop: the owner\'s Reset or Remove after the game stopped is refused at once, and takes nobody out', async () => {
        const s = setup();
        try {
            const { worker, last } = await upToLastTurn(s.games);
            const { j, k, aj, ak } = queueUp(s);
            worker.answer(last, { error: 'view blew up' });   // the FAIL_LIMIT-th failure in a row: the game stops
            await within(Promise.all([j.first, k.first, aj.first, ak.first]), 'every waiting player');
            assert.strictEqual(s.games.running('robot1').running, false);
            const players = s.games.running('robot1').players;
            assert.ok(players > 0, 'the stopped game still lists its players');

            const r = rec();
            assert.deepStrictEqual(s.games.owner(s.owner, { action: 'reset' }, r.reply), { ok: false, error: 'There is no game running here.' });
            const m = rec();
            assert.deepStrictEqual(s.games.owner(s.owner, { action: 'remove', args: { player: 'usr_join' } }, m.reply), { ok: false, error: 'There is no game running here.' });
            await flush(); await flush();
            assert.deepStrictEqual([r.a.length, m.a.length], [0, 0], 'refused in the return, never answered again later');
            assert.strictEqual(s.games.running('robot1').players, players, 'nobody is taken out of a game that never heard');

            s.releaseSave();
            await flush(); await flush();
            assert.deepStrictEqual([j.a.length, k.a.length, aj.a.length, ak.a.length, r.a.length, m.a.length], [1, 1, 1, 1, 0, 0]);
        } finally { await closeGames(s.games); }
    });

    await check('stage-failed-game::reset-while-running: the owner\'s Reset answers a join still waiting for its lookup at once, in a game that keeps running', async () => {
        const s = setup();
        try {
            const attaching = s.games.attach('robot1');
            const load = await within(FakeWorker.loaded, 'the game to load');
            const worker = FakeWorker.last;
            worker.auto = true;
            worker.answer(load, { ok: true, meta: META });
            await attaching;

            const j = rec(); const k = rec();
            assert.strictEqual(s.games.input(s.joiner, { input: { type: 'join' } }, j.reply).pending, true);
            assert.strictEqual(s.games.input(s.joiner, { input: { type: 'key', key: 'a', down: true } }, k.reply).pending, true);
            const r = rec();
            assert.strictEqual(s.games.owner(s.owner, { action: 'reset' }, r.reply).pending, true);

            await within(Promise.all([j.first, k.first]), 'the join the Reset took out and the move behind it');
            assert.deepStrictEqual(j.a, [{ ok: false, error: TAKEN_OUT }]);
            assert.deepStrictEqual(k.a, [{ ok: false, error: TAKEN_OUT }]);
            await within(r.first, 'the Reset');
            assert.deepStrictEqual(r.a, [{ ok: true }], 'the running game plays the Reset');
            assert.strictEqual(s.games.running('robot1').running, true);

            s.releaseSave();
            await flush(); await flush();
            assert.deepStrictEqual([j.a.length, k.a.length, r.a.length], [1, 1, 1]);
        } finally { await closeGames(s.games); }
    });

    done();
})();
