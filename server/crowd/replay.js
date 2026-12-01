'use strict';
/**
 * The replay simulator (plan §H2 stage 3: "a replay simulator runs it against a recorded session of real inputs, and
 * only then can it go live"). It plays a recorded crowd (the robot's last ten minutes, from session.js's recorder, or a
 * sample crowd when nothing was recorded) through the same steps as the live ticker, every 250 ms: each person's
 * latest input, the owner and Mod overrides, then the mixer (a built-in style, or the owner's code through
 * custom.js), held to the viewer cap and the robot's ranges. Nothing is sent to any robot.
 *
 *   replay({ inputs, cfg, custom, code, key, tickMs }) → { ok, error, ticks, moving, failed, styles, trace, sample }
 *
 * `styles` compares the same recording under every built-in style, so the owner sees what their code changes; `trace`
 * is the owner's code tick by tick (at most 400 ticks, each { t, axes, why, people }).
 */
const { mix, held, configOf, STYLES } = require('./mixers');

const TICK_MS = 250;
const MAX_TICKS = 2400;   // ten minutes
const MAX_TRACE = 400;
const SPARK_POINTS = 60;

/** The forward axis when the robot has one (throttle, x, forward), else its first. */
const mainAxis = (axes) => Object.keys(axes).find((a) => /throttle|forward|^x$/.test(a)) || Object.keys(axes)[0];

/** A line of at most SPARK_POINTS values (each the mean of its stretch), two decimals: what the owner's card draws. */
function downsample(values, n = SPARK_POINTS) {
    if (values.length <= n) return values.map((v) => Math.round(v * 100) / 100);
    const out = [];
    for (let i = 0; i < n; i += 1) {
        const a = Math.floor((i * values.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * values.length) / n));
        const part = values.slice(a, b);
        out.push(Math.round((part.reduce((s, v) => s + v, 0) / part.length) * 100) / 100);
    }
    return out;
}

/** A sample crowd for a robot with nothing recorded: three people for eight seconds, pulling different ways. */
function sampleInputs(axes) {
    const names = Object.keys(axes || {});
    const fwd = names.find((a) => /throttle|^x$|forward/.test(a)) || names[0];
    const turn = names.find((a) => /steer|rotation|turn|yaw/.test(a)) || names[1] || names[0];
    const out = [];
    for (let t = 0; t <= 8000; t += 200) {
        out.push({ who: 'sample-a', role: 'viewer', axes: { [fwd]: 1 }, at: t });
        if (t % 400 === 0) out.push({ who: 'sample-b', role: 'anon', axes: { [turn]: -1 }, at: t + 50 });
        if (t >= 2000 && t <= 6000) out.push({ who: 'sample-c', role: 'anon', axes: { [fwd]: -0.5, [turn]: t % 800 === 0 ? 1 : -1 }, at: t + 120 });
    }
    return out;
}

function summaryOf(steps) {
    const moving = steps.filter((s) => s.axes && Object.values(s.axes).some((v) => Math.abs(v) > 0.01)).length;
    const mean = {};
    for (const s of steps) for (const [axis, v] of Object.entries(s.axes || {})) mean[axis] = (mean[axis] || 0) + Math.abs(v);
    for (const axis of Object.keys(mean)) mean[axis] = Math.round((mean[axis] / (steps.length || 1)) * 1000) / 1000;
    return { ticks: steps.length, moving, mean_abs: mean };
}

/**
 * Play the recording. A custom run needs `custom` (createCustomMixers), `code` and a `key` of its own (the replay never
 * shares the live mixer's state).
 */
async function replay({ inputs, cfg: rawCfg, custom = null, code = null, key = 'replay', tickMs = TICK_MS } = {}) {
    const cfg = configOf({ ...rawCfg, style: 'mixed', mixer: null });
    if (!Object.keys(cfg.axes).length) return { ok: false, error: 'this robot has no drive axes to mix' };
    let recorded = (Array.isArray(inputs) ? inputs : []).filter((i) => i && typeof i.who === 'string' && Number.isFinite(i.at)).sort((a, b) => a.at - b.at);
    const sample = !recorded.length;
    if (sample) recorded = sampleInputs(cfg.axes);
    const start = recorded[0].at;
    const end = Math.min(recorded[recorded.length - 1].at + cfg.windowMs + tickMs, start + MAX_TICKS * tickMs);
    const runs = Object.fromEntries(STYLES.filter((s) => s !== 'custom').map((s) => [s, []]));
    const trace = [];
    const customSteps = [];
    let failed = 0, lastError = null;
    const people = new Map();
    let i = 0;
    for (let t = start; t <= end; t += tickMs) {
        while (i < recorded.length && recorded[i].at <= t) { const x = recorded[i++]; people.set(x.who, { ...x, count: ((people.get(x.who) || {}).count || 0) + 1 }); }
        const live = [...people.values()];
        const tickCfg = { ...cfg, windowMs: Math.min(2000, cfg.windowMs + tickMs) };
        for (const style of Object.keys(runs)) {
            const out = mix(live, { ...tickCfg, style }, t);
            runs[style].push({ axes: out.axes, why: out.why });
        }
        if (custom && code) {
            const base = mix(live, tickCfg, t);
            let step = { t: t - start, axes: base.axes, why: base.why, people: base.telemetry ? base.telemetry.people : 0 };
            if (base.crowd && base.crowd.length && !base.override) {
                const own = await custom.mix(key, code, base.crowd, cfg, t);
                if (own) step = { ...step, axes: own.axes ? held(own.axes, cfg) : null, why: own.why || 'custom' };
                else { failed += 1; lastError = custom.lastError ? custom.lastError(key) : null; step = { ...step, why: 'fallback' }; }
            }
            customSteps.push(step);
            if (trace.length < MAX_TRACE) trace.push(step);
        }
    }
    const styles = Object.fromEntries(Object.entries(runs).map(([s, steps]) => [s, summaryOf(steps)]));
    const out = { ok: true, sample, ticks: runs.mixed.length, styles };
    if (custom && code) {
        out.custom = summaryOf(customSteps);
        // Its push on the forward axis tick by tick beside Mixed's on the same crowd, for the owner's card.
        const axis = mainAxis(cfg.axes);
        const at = (s) => (s && s.axes && Number.isFinite(s.axes[axis]) ? s.axes[axis] : 0);
        out.spark = { axis, yours: downsample(customSteps.map(at)), mixed: downsample(runs.mixed.map(at)) };
        out.failed = failed;
        out.ok = failed === 0;
        if (failed) out.error = `your mixer failed on ${failed} of ${customSteps.length} ticks${lastError ? `: ${lastError}` : ''}`;
        out.trace = trace;
    }
    return out;
}

module.exports = { replay, sampleInputs, downsample, TICK_MS };
