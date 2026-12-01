'use strict';
/**
 * People's own crowd mixers (plan §H2 stage 3; the owner: "the most modular configurable customizable system with code
 * editing and AI features … for users to vibe code it however they want"). A mixer is a small pure function the robot's
 * owner writes, or has an agent write:
 *
 *   function mix(inputs, config, state) {
 *     // inputs  [{ who, role, axes: { throttle, steer, … }, at, count }]: each person's latest fresh input
 *     // config  { axes: { throttle: [-1, 1], … }, cap, windowMs }
 *     // state   an object kept between calls (16 KB at most): counters, a vote, a memory of the last pick
 *     return { axes: { throttle: 0.4, steer: 0 }, why: 'the loudest side' };
 *   }
 *
 * It only proposes. Bot's shared rules sit after it and no mixer can change them (server/crowd/mixers.js): the owner's
 * input beats it, then a Mod's or an Operator's while they send, its proposal is held to the viewer speed cap and the
 * robot's ranges, and the robot's own safety (STOP, commissioned ranges, deadlines, auto-stop) sits below all of that
 * in the gate and in Link. A mixer that throws, runs late or answers nonsense is skipped for that tick: the built-in
 * Mixed style drives instead, and after FAIL_LIMIT failures in a row it is switched off for that robot until it is
 * saved again.
 *
 * The code runs in QuickJS on one worker thread (custom-worker.js): no network, no files, no clock but `now`, 8 MB of
 * memory, 15 ms a call.
 *
 *   createCustomMixers({ log, limits, WorkerImpl }) → { check(code), mix(key, code, people, cfg, now), close() }
 */
const path = require('path');

const LIMITS = Object.freeze({ memory: 8 * 1024 * 1024, loadMs: 200, callMs: 15 });
const MAX_CODE = 20000;
const MAX_STATE = 16 * 1024;
const FAIL_LIMIT = 20;
const REPLY_MS = 250;
// A load happens once per saved version, and the first one after a start may wait for QuickJS's WebAssembly.
const LOAD_REPLY_MS = 3000;

function createCustomMixers({ log = console, limits = LIMITS, WorkerImpl = null } = {}) {
    let worker = null;
    let seq = 0;
    const waiting = new Map();          // id → { resolve, timer }
    const ready = new Map();            // key → the code it was loaded with (a promise while loading)
    const states = new Map();           // key → state object
    const failures = new Map();         // key → failures in a row
    const errors = new Map();           // key → the last failure, in words
    let closed = false;

    function spawn() {
        if (worker || closed) return worker;
        const W = WorkerImpl || require('worker_threads').Worker;
        worker = new W(path.join(__dirname, 'custom-worker.js'));
        if (typeof worker.unref === 'function') worker.unref();
        worker.on('message', (msg) => {
            const w = msg && waiting.get(msg.id);
            if (!w) return;
            waiting.delete(msg.id);
            clearTimeout(w.timer);
            w.resolve(msg);
        });
        const lost = (why) => {
            worker = null;
            ready.clear();
            for (const [id, w] of waiting) { clearTimeout(w.timer); w.resolve({ id, error: why }); }
            waiting.clear();
        };
        worker.on('error', (err) => { if (log && log.warn) log.warn(`[crowd] mixer worker failed: ${err && err.message}`); lost('the mixer worker stopped'); });
        worker.on('exit', () => lost('the mixer worker stopped'));
        return worker;
    }

    function ask(msg, ms) {
        const w = spawn();
        if (!w) return Promise.resolve({ error: 'closed' });
        const id = ++seq;
        return new Promise((resolve) => {
            const timer = setTimeout(() => { waiting.delete(id); resolve({ id, error: 'no answer in time' }); }, ms);
            if (typeof timer.unref === 'function') timer.unref();
            waiting.set(id, { resolve, timer });
            w.postMessage({ ...msg, id });
        });
    }

    function codeProblem(code) {
        if (typeof code !== 'string' || !code.trim()) return 'a mixer needs code';
        if (code.length > MAX_CODE) return `a mixer is at most ${MAX_CODE} characters`;
        return null;
    }

    async function load(key, code) {
        const had = ready.get(key);
        if (had === code) return null;
        if (had && typeof had.then === 'function') { const e = await had; if (ready.get(key) === code) return null; if (e) return e; }
        const p = ask({ type: 'load', key, code, limits }, LOAD_REPLY_MS + limits.loadMs).then((r) => (r.ok ? null : (r.error || 'it did not load')));
        ready.set(key, p);
        const err = await p;
        if (err) ready.delete(key); else ready.set(key, code);
        return err;
    }

    /** Load it once and call it on a sample crowd → { ok, error?, out? }: what saving a mixer checks first. */
    async function check(code) {
        const bad = codeProblem(code);
        if (bad) return { ok: false, error: bad };
        const key = `check:${++seq}`;
        try {
            const err = await load(key, code);
            if (err) return { ok: false, error: err };
            const cfg = { axes: { throttle: [-1, 1], steer: [-1, 1] }, cap: 0.5, windowMs: 250 };
            const people = [{ who: 'a', role: 'viewer', axes: { throttle: 1, steer: 0 }, at: 1000, count: 3 }, { who: 'b', role: 'anon', axes: { throttle: 0, steer: -1 }, at: 1100, count: 1 }];
            const r = await ask({ type: 'mix', key, input: { inputs: people, config: cfg, state: {}, now: 1200 }, limits }, REPLY_MS + limits.callMs);
            if (r.error) return { ok: false, error: r.error };
            const out = proposalOf(r.out, cfg);
            if (!out.ok) return { ok: false, error: out.error };
            return { ok: true, out: out.axes };
        } finally {
            ready.delete(key);
            if (worker) worker.postMessage({ type: 'drop', key });
        }
    }

    /**
     * The mixer's proposal for this tick → { axes, why } or null (skip: the built-in style drives). key names a robot's
     * mixer at its saved version; people and cfg are what mixers.js already holds (each person's latest fresh input,
     * the checked config).
     */
    async function mix(key, code, people, cfg, now) {
        if (closed || (failures.get(key) || 0) >= FAIL_LIMIT) return null;
        const fail = (why) => {
            errors.set(key, String(why || 'failed').slice(0, 300));
            const n = (failures.get(key) || 0) + 1;
            failures.set(key, n);
            if (n === FAIL_LIMIT && log && log.warn && !String(key).startsWith('replay:')) log.warn(`[crowd] mixer ${key} switched off after ${n} failures in a row: ${why}`);
            return null;
        };
        const loadErr = await load(key, code);
        if (loadErr) return fail(loadErr);
        const input = { inputs: people.map((p) => ({ who: p.who, role: p.role, axes: p.axes, at: p.at, count: p.count })),
            config: { axes: cfg.axes, cap: cfg.cap, windowMs: cfg.windowMs }, state: states.get(key) || {}, now };
        const r = await ask({ type: 'mix', key, input, limits }, REPLY_MS + limits.callMs);
        if (r.error) { if (/longer than|stopped|in time/.test(r.error)) ready.delete(key); return fail(r.error); }
        const out = proposalOf(r.out, cfg);
        if (!out.ok) return fail(out.error);
        let kept = r.state && typeof r.state === 'object' ? r.state : {};
        try { if (JSON.stringify(kept).length > MAX_STATE) kept = {}; } catch { kept = {}; }
        states.set(key, kept);
        failures.delete(key);
        return { axes: out.axes, why: out.why };
    }

    /** Forget a robot's mixer (saved again, deleted, or no longer used): its state, its failures, its runtime. */
    function forget(key) {
        states.delete(key);
        failures.delete(key);
        errors.delete(key);
        ready.delete(key);
        if (worker) worker.postMessage({ type: 'drop', key });
    }

    function failing(key) { return (failures.get(key) || 0) >= FAIL_LIMIT; }
    function lastError(key) { return errors.get(key) || null; }

    async function close() {
        closed = true;
        const w = worker;
        worker = null;
        for (const [id, x] of waiting) { clearTimeout(x.timer); x.resolve({ id, error: 'closed' }); }
        waiting.clear();
        if (w) await w.terminate();
    }

    return { check, mix, forget, failing, lastError, close };
}

/** A mixer's answer, checked: numbers on axes the robot has (others ignored); nothing else is trusted. */
function proposalOf(out, cfg) {
    if (out === null) return { ok: true, axes: null, why: '' };
    if (!out || typeof out !== 'object' || !out.axes || typeof out.axes !== 'object') return { ok: false, error: 'mix must return { axes: { … } } (or null for nothing this tick)' };
    const axes = {};
    for (const axis of Object.keys(cfg.axes || {})) {
        const v = out.axes[axis];
        if (v === undefined) { axes[axis] = 0; continue; }
        if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `axes.${axis} must be a number` };
        axes[axis] = v;
    }
    return { ok: true, axes, why: typeof out.why === 'string' ? out.why.slice(0, 80) : '' };
}

module.exports = { createCustomMixers, proposalOf, LIMITS, MAX_CODE, FAIL_LIMIT };
