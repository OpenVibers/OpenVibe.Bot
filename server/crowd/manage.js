'use strict';
/**
 * What the owner does with a crowd robot's steering, shared by the API (/api/v1/robots/:id/crowd-mixers…) and the owner's
 * page forms (server/web/routes.js): replay a mixer, try code without saving it, pick the crowd's style and speed, and
 * put a mixer to use. A mixer drives only after its current code passed a replay (server/crowd/replay.js).
 *
 *   createCrowdManage({ domain, hub }) → { replayCode, replayMixer, setCrowd, useMixer, stopMixer, crowdOf }
 */
const { replay } = require('./replay');
const { BotError, json } = require('../util');
const { getProfile } = require('../profiles');

const SPEEDS = [0.25, 0.5, 0.75, 1];
const BUILT_IN = ['tug', 'last', 'mixed'];

function createCrowdManage({ domain, hub }) {
    const ready = () => {
        if (!domain.crowdMixers || !hub || !hub.crowdCustom) throw new BotError(503, 'bot.mixers_unavailable', 'crowd mixers are not running here');
        return { store: domain.crowdMixers, custom: hub.crowdCustom };
    };
    const crowdOf = (robot) => (json(robot.limits, {}).crowd || {});

    async function cfgOf(robot) {
        const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        return domain.control.crowdConfig(robot, row ? row.profile : null);
    }

    /** Replay code over the robot's recorded crowd (or the sample crowd) → the replay's answer (replay.js). */
    async function replayCode(robot, code) {
        const { custom } = ready();
        const key = `replay:${robot.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        try {
            return await replay({ inputs: hub.crowdRecording(robot.id), cfg: await cfgOf(robot), custom, code, key });
        } finally { custom.forget(key); }
    }

    const summary = (r) => ({ ok: !!r.ok, sample: !!r.sample, ticks: r.ticks || 0, failed: r.failed || 0, error: r.error || null, custom: r.custom || null, styles: r.styles || {}, spark: r.spark || null });

    /** Replay a saved mixer and keep the result on it (it may then be used) → { replay, mixer }. */
    async function replayMixer(robot, mixerId) {
        const { store } = ready();
        const m = await store.get(robot.id, mixerId);
        if (!m) throw new BotError(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        const out = await replayCode(robot, m.source);
        const kept = await store.replayed(robot.id, m.id, m.source, summary(out));
        return { replay: { ...summary(out), trace: out.trace || [] }, mixer: kept };
    }

    async function writeCrowd(robot, change) {
        const stored = json(robot.limits, {});
        const crowd = { ...(stored.crowd || {}), ...change };
        for (const k of Object.keys(crowd)) if (crowd[k] === undefined) delete crowd[k];
        await domain.robots.update(robot.id, { limits: { ...stored, crowd } });
        if (hub && hub.broadcast) hub.broadcast(robot.id);
    }

    /** Put a mixer to use: only one whose current code passed a replay. */
    async function useMixer(robot, mixerId) {
        const { store } = ready();
        const m = await store.get(robot.id, mixerId);
        if (!m) throw new BotError(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        if (!m.replayed_at || !(m.replay && m.replay.ok)) throw new BotError(409, 'bot.mixer_not_replayed', 'Replay it first: a mixer drives only after its current code passed a replay.');
        const had = crowdOf(robot).mixer;
        await writeCrowd(robot, { style: 'custom', mixer: m.id });
        if (had && had !== m.id) hub.crowdForgetMixer(robot.id, had);
        return m;
    }

    /** Back to a built-in style (Mixed unless one is named). */
    async function stopMixer(robot, style = 'mixed') {
        const had = crowdOf(robot).mixer;
        await writeCrowd(robot, { style: BUILT_IN.includes(style) ? style : 'mixed', mixer: undefined });
        if (had) hub.crowdForgetMixer(robot.id, had);
    }

    /** The owner's page: a style (tug, last, mixed, or custom:<mixer id>) and the crowd's speed (a fraction of full). */
    async function setCrowd(robot, { style, speed }) {
        const s = String(style || '');
        const cap = Number(speed);
        if (speed !== undefined && !SPEEDS.includes(cap)) throw new BotError(422, 'bot.invalid_input', 'choose the crowd\'s speed');
        if (s.startsWith('custom:')) {
            await useMixer(robot, s.slice(7));
            if (speed !== undefined) await writeCrowd(await domain.robots.get(robot.id), { cap });
            return;
        }
        if (!BUILT_IN.includes(s)) throw new BotError(422, 'bot.invalid_input', 'choose how the crowd steers');
        const had = crowdOf(robot).mixer;
        await writeCrowd(robot, { style: s, mixer: undefined, ...(speed !== undefined ? { cap } : {}) });
        if (had) hub.crowdForgetMixer(robot.id, had);
    }

    return { replayCode, replayMixer, summary, setCrowd, useMixer, stopMixer, crowdOf, ready };
}

module.exports = { createCrowdManage, SPEEDS, BUILT_IN };
