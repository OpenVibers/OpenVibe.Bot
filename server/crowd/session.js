'use strict';
/**
 * Crowd control, stage 2: the live part (plan §H2). A robot whose access_policy is `crowd` is driven by everyone in its
 * panel at once: each person's drive is an input here, never a command of its own; every tick (250 ms) the robot's
 * mixer (server/crowd/mixers.js) turns the fresh inputs into one drive, which realtime.js sends through the same gate
 * as any operator's command (domain.control.prepare as the `crowd` role: the owner's limits, cooldown and sole control
 * still apply), then to the device with its own deadline.
 *
 *   createCrowd({ send, configFor, onTick, now, setTimer, clearTimer, intervalMs })
 *     input(robotId, { who, axes })   one person's latest drive (who: a subject, or a hashed anon id); → accepted
 *     pause(robotId, ms, role)        the owner, a Mod or an Operator drove directly: the crowd waits (default 1 s)
 *   onTick(robotId, { people, pull, style, override, paused }) after every tick that holds people, paused or not
 *     (realtime.js sends it as bot.crowd-tick@1, at most twice a second)
 *     telemetry(robotId)              the last tick's telemetry, or null
 *     forget(robotId) / stop()        drop a robot's inputs / every timer
 *     people(robotId)                 [{ who, at, inputs }] holding a recent drive, newest first (the owner's list)
 *     kick(robotId, who, ms)          the owner or a Mod takes someone out of the crowd for ms: their drive goes now and
 *                                     their inputs are refused (bot.crowd_kicked) until then
 *
 * A ticker runs only while a robot holds a fresh input; an idle crowd sends nothing, so the device's own deadline and
 * Bot's movement lease stop the robot. Nothing here talks to a socket or the database: realtime.js passes `send`.
 */
const { mix, held: holdToRules, configOf } = require('./mixers');

const TICK_MS = 250;
// Between mixes the last drive is sent again (12-01, the owner: driving should "feel nicer and smoother"). A drive lives
// 300 ms from when Bot sends it; a mix every 250 ms reached the robot over Wi-Fi with less than that left, and its wheels
// braked between commands. A beat every 125 ms: a mix on every second one (still every 250 ms, as mixers and replays
// expect), the last drive again on the one between.
const HOLD_MS = 125;
const PAUSE_MS = 1000;
const MAX_PEOPLE = 500;          // one robot's crowd: inputs past this are refused until a slot frees
const MAX_AXES = 8;
// The recorder (stage 3's replay simulator): each robot's crowd inputs of the last ten minutes, in memory only.
const RECORD_MS = 10 * 60 * 1000;
const RECORD_MAX = 6000;

function cleanAxes(axes) {
    if (!axes || typeof axes !== 'object' || Array.isArray(axes)) return null;
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(axes)) {
        if (!/^[a-z][a-z0-9_]{0,31}$/.test(k) || typeof v !== 'number' || !Number.isFinite(v)) continue;
        out[k] = Math.max(-1, Math.min(1, v));
        if (++n >= MAX_AXES) break;
    }
    return n ? out : null;
}

function createCrowd({ send, configFor, onTick = null, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, intervalMs = TICK_MS, holdMs = HOLD_MS, log = console, custom = null } = {}) {
    if (typeof send !== 'function' || typeof configFor !== 'function') throw new TypeError('createCrowd needs send(robotId, axes, telemetry) and configFor(robotId)');
    const robots = new Map();   // robotId → { people: Map(who → input), timer, busy, telemetry }
    // robotId → { until, role }: when the crowd waits to, and for whom. Its own map: the owner may drive before anyone
    // in the crowd has steered.
    const pauses = new Map();
    const kicked = new Map();   // robotId → Map(who → until)
    const records = new Map();  // robotId → [{ who, role, axes, at }] the last RECORD_MS, oldest first

    function record(robotId, entry) {
        let list = records.get(robotId);
        if (!list) {
            if (records.size >= 200) records.delete(records.keys().next().value);
            list = [];
            records.set(robotId, list);
        }
        list.push(entry);
        const floor = entry.at - RECORD_MS;
        let drop = 0;
        while (drop < list.length && (list[drop].at < floor || list.length - drop > RECORD_MAX)) drop += 1;
        if (drop) list.splice(0, drop);
    }

    function isKicked(robotId, who, t = now()) {
        const m = kicked.get(robotId);
        const until = m && m.get(who);
        if (!until) return false;
        if (until > t) return true;
        m.delete(who);
        if (!m.size) kicked.delete(robotId);
        return false;
    }

    function slot(robotId) {
        let r = robots.get(robotId);
        if (!r) { r = { people: new Map(), timer: null, busy: false, telemetry: null }; robots.set(robotId, r); }
        return r;
    }

    function stopTimer(r) { if (r.timer) { clearTimer(r.timer); r.timer = null; } }

    /** One beat: a mix when one is due, else the last drive again (nothing when the crowd is idle or paused). */
    async function beat(robotId) {
        const r = robots.get(robotId);
        if (!r || r.busy) return;
        if (!holdMs || holdMs >= intervalMs || now() - (r.mixedAt || 0) >= intervalMs - holdMs / 2) { await tick(robotId); return; }
        const held = pauses.get(robotId);
        if (!r.last || (held && now() < held.until)) return;
        r.busy = true;
        try { await send(robotId, r.last, null); } catch (err) {
            if (log && log.warn) log.warn(`[crowd] ${robotId}: ${err && err.message}`);
        } finally { r.busy = false; }
    }

    async function tick(robotId) {
        const r = robots.get(robotId);
        if (!r || r.busy) return;
        r.busy = true;
        try {
            const cfg = configOf(await configFor(robotId));
            const t = now();
            r.mixedAt = t;
            r.last = null;
            // Inputs past four windows are gone; with none left the ticker stops (and the robot with its deadline).
            for (const [who, input] of r.people) if (t - input.at > cfg.windowMs * 4) r.people.delete(who);
            if (!r.people.size) { stopTimer(r); robots.delete(robotId); return; }
            const held = pauses.get(robotId) || null;
            const paused = !!(held && t < held.until);
            if (held && !paused) pauses.delete(robotId);
            // An input counts for its window plus one tick: the tick that follows it always sees it, however the
            // timer and the database wait line up (a window equal to the tick would otherwise miss a single press).
            const out = mix([...r.people.values()], { ...cfg, windowMs: Math.min(2000, cfg.windowMs + intervalMs) }, t);
            // The owner's own mixer (stage 3) proposes the crowd's part; overrides already won above, and a mixer that
            // fails, runs late or is switched off leaves Mixed's result (out) in place.
            if (cfg.style === 'custom' && cfg.mixer && custom && out.crowd && out.crowd.length && !out.override) {
                const own = await custom.mix(cfg.mixer.key, cfg.mixer.code, out.crowd, cfg, t);
                if (own) { out.axes = own.axes ? holdToRules(own.axes, cfg) : null; out.why = 'custom'; }
            }
            r.telemetry = out.telemetry || null;
            if (onTick && r.telemetry) {
                try { onTick(robotId, { people: r.telemetry.people, pull: r.telemetry.pull, style: r.telemetry.style, override: paused ? { role: held.role } : null, paused }); } catch { /* a listener never stops the crowd */ }
            }
            if (!paused && out.axes) { await send(robotId, out.axes, out.telemetry); r.last = out.axes; }
        } catch (err) {
            if (log && log.warn) log.warn(`[crowd] ${robotId}: ${err && err.message}`);
        } finally {
            r.busy = false;
        }
    }

    function input(robotId, { who, axes, role = 'viewer' } = {}) {
        const clean = cleanAxes(axes);
        if (!robotId || !who || !clean) return { accepted: false, code: 'bot.invalid_input', reason: 'a crowd input is a drive with numeric axes' };
        if (isKicked(robotId, who)) return { accepted: false, code: 'bot.crowd_kicked', reason: 'The owner or a Mod took you out of the crowd for a while.' };
        const r = slot(robotId);
        if (!r.people.has(who) && r.people.size >= MAX_PEOPLE) return { accepted: false, code: 'bot.crowd_full', reason: 'the crowd is full right now' };
        const had = r.people.get(who);
        const at = now();
        r.people.set(who, { who, role, axes: clean, at, inputs: (had ? had.inputs || 0 : 0) + 1 });
        record(robotId, { who, role, axes: clean, at });
        if (!r.timer) {
            // The first input of a quiet crowd moves the robot now, not a tick later; the ticker carries on from there.
            r.timer = setTimer(() => { beat(robotId); }, holdMs && holdMs < intervalMs ? holdMs : intervalMs);
            if (r.timer && r.timer.unref) r.timer.unref();
            setImmediate(() => { tick(robotId); });
        }
        return { accepted: true, steering: r.people.size };
    }

    function pause(robotId, ms = PAUSE_MS, role = 'owner') {
        const t = now();
        if (pauses.size > 1000) for (const [id, held] of pauses) if (held.until <= t) pauses.delete(id);
        const had = pauses.get(robotId);
        // The owner outranks a Mod or an Operator for the length of the wait; the later end wins.
        const keep = had && had.until > t && had.role === 'owner' && role !== 'owner';
        pauses.set(robotId, { until: Math.max(had ? had.until : 0, t + ms), role: keep ? had.role : role });
    }

    function forget(robotId) {
        const r = robots.get(robotId);
        if (r) { stopTimer(r); robots.delete(robotId); }
        pauses.delete(robotId);
    }

    function stop() { for (const id of [...robots.keys()]) forget(id); kicked.clear(); records.clear(); }

    /** The robot's recorded inputs (the last ten minutes), for the replay simulator; people as the crowd knows them. */
    function recording(robotId) {
        const list = records.get(robotId) || [];
        const floor = now() - RECORD_MS;
        return list.filter((e) => e.at >= floor).map((e) => ({ ...e, axes: { ...e.axes } }));
    }

    function people(robotId) {
        const r = robots.get(robotId);
        if (!r) return [];
        return [...r.people.values()].map((p) => ({ who: p.who, at: p.at, inputs: p.inputs || 1 })).sort((a, b) => b.at - a.at);
    }

    function kick(robotId, who, ms) {
        if (!robotId || !who || !(ms > 0)) return false;
        let m = kicked.get(robotId);
        if (!m) { m = new Map(); kicked.set(robotId, m); }
        if (m.size >= MAX_PEOPLE && !m.has(who)) return false;
        m.set(who, now() + ms);
        const r = robots.get(robotId);
        if (r) r.people.delete(who);
        return true;
    }

    return { input, pause, forget, stop, tick, people, kick, isKicked, recording, telemetry: (robotId) => (robots.get(robotId) || {}).telemetry || null, size: (robotId) => ((robots.get(robotId) || {}).people || new Map()).size };
}

module.exports = { createCrowd, cleanAxes, TICK_MS, HOLD_MS, PAUSE_MS, MAX_PEOPLE };
