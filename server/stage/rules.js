'use strict';
// A stage's rules (the owner, 12-03: "way more over-engineered … super customizable"): what the stage does by itself.
// A rule element says when (every N minutes, each day at a time in the owner's zone, or the moment a live value crosses
// a line) and what (up to four: one of the game's owner tools, a poll's close / open / reset, showing or hiding another
// element). Bot runs them while the stage is open (someone watching it: the game runs then too), once a second; the
// last time each ran is kept (stage_element_state), so "every 30 minutes" holds across restarts. Nothing in a rule is
// code: every name, element and value it touches is checked when it is saved (catalog.js cleanRule) and again here.

const TICK_MS = 1000;
const HISTORY = 10;

/** The minutes of the day it is now in a zone (IANA), and the day itself (yyyy-mm-dd), or UTC when the zone is unknown. */
function zoned(ms, tz) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
        const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
        return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
    } catch {
        const d = new Date(ms);
        return { day: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
    }
}

/** Whether a live value holds (the same comparisons as an element's show-when, server side). */
function holds(raw, op, than) {
    const empty = raw === '' || raw === null || raw === undefined || raw === 0 || raw === '0' || raw === false;
    if (op === 'set') return !empty;
    if (op === 'empty') return empty;
    const a = Number(raw); const b = Number(than);
    const nums = raw !== '' && raw !== null && raw !== undefined && Number.isFinite(a) && Number.isFinite(b);
    if (op === '=') return nums ? a === b : String(raw) === String(than);
    if (op === '!=') return nums ? a !== b : String(raw) !== String(than);
    if (!nums) return false;
    return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
}

/**
 * Whether a rule is due now. state: { last (ms it last ran), held (its condition held at the last look), day (the day it
 * last ran at its time) }. Pure: the scheduler and the tests share it.
 */
function due(trigger, state, nowMs, value) {
    const last = state.last || 0;
    if (trigger.type === 'every') return nowMs - last >= trigger.minutes * 60000;
    if (trigger.type === 'daily') {
        const z = zoned(nowMs, trigger.tz);
        const [h, m] = trigger.at.split(':').map(Number);
        return z.minute >= h * 60 + m && z.minute < h * 60 + m + 5 && state.day !== z.day;
    }
    if (trigger.type === 'when') {
        const now = holds(value, trigger.op, trigger.than);
        const crossed = now && !state.held;
        state.held = now;
        return crossed && nowMs - last >= (trigger.cooldown_s || 60) * 1000;
    }
    return false;
}

function createStageRules({ store, elementsOf, valueOf, act, now = () => Date.now(), log = console }) {
    const robots = new Set();      // robots whose stage is open (attach), dropped when nobody watches
    const states = new Map();      // rule element id → { last, held, day, history: [] }
    const loading = new Map();
    let timer = null;
    let closed = false;

    async function stateOf(id) {
        if (states.has(id)) return states.get(id);
        if (!loading.has(id)) {
            loading.set(id, (async () => {
                const saved = await store.state(id).catch(() => null);
                const s = { last: Number(saved && saved.last) || 0, held: true, day: (saved && saved.day) || '', history: Array.isArray(saved && saved.history) ? saved.history.slice(0, HISTORY) : [] };
                // A "when" rule starts as if its condition held: it fires on a crossing seen here, not on the first look.
                states.set(id, s);
                return s;
            })().finally(() => loading.delete(id)));
        }
        return loading.get(id);
    }
    const keep = (id, s) => store.putState(id, { last: s.last, day: s.day, history: s.history }).catch((e) => log.warn(`[stage] rule state: ${e.message}`));

    /** Runs a rule's actions now (on its time, or the owner's "Run it now") → [{ do, ok, error? }]. */
    async function run(robotId, rule, why) {
        const s = await stateOf(rule.id);
        const t = now();
        const results = [];
        for (const a of rule.props.actions || []) {
            let r;
            try { r = await act(robotId, a); } catch (e) { r = { ok: false, error: e.message }; }
            results.push({ do: a.do, ok: r.ok !== false, ...(r.error ? { error: String(r.error).slice(0, 120) } : {}) });
        }
        s.last = t;
        if (rule.props.trigger.type === 'daily') s.day = zoned(t, rule.props.trigger.tz).day;
        s.history.unshift({ at: new Date(t).toISOString(), why, results });
        s.history.length = Math.min(s.history.length, HISTORY);
        await keep(rule.id, s);
        return results;
    }

    async function tickRobot(robotId) {
        const list = await elementsOf(robotId);
        for (const rule of list) {
            if (rule.kind !== 'rule' || !rule.enabled) continue;
            const tr = rule.props.trigger;
            const s = await stateOf(rule.id);
            const value = tr.type === 'when' ? await valueOf(robotId, tr.value) : undefined;
            if (due(tr, s, now(), value)) await run(robotId, rule, tr.type);
        }
    }

    async function tick(isOpen) {
        for (const robotId of [...robots]) {
            if (!isOpen(robotId)) { robots.delete(robotId); continue; }
            await tickRobot(robotId).catch((e) => log.warn(`[stage] rules ${robotId}: ${e.message}`));
        }
    }

    return {
        /** The stage is open (someone joined): its rules run until nobody watches. */
        watch(robotId, isOpen) {
            if (closed) return;
            robots.add(robotId);
            if (!timer) {
                timer = setInterval(() => { tick(isOpen).catch(() => {}); }, TICK_MS);
                if (timer.unref) timer.unref();
            }
        },
        run,
        /** A rule's last runs, for the Stage page. */
        async historyOf(id) { const s = await stateOf(id); return { last: s.last ? new Date(s.last).toISOString() : null, history: s.history }; },
        forget(keepIds) { for (const id of [...states.keys()]) if (!keepIds.has(id)) states.delete(id); },
        close() { closed = true; if (timer) clearInterval(timer); timer = null; robots.clear(); },
        _tick: tick, _states: states,
    };
}

module.exports = { createStageRules, due, holds, zoned };
