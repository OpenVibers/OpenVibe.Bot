'use strict';
/**
 * The live screen (plan T14, contracts 0.182.0): a machine's owner watches its screen on their own private OpenRestream
 * stream. Used by the API (POST/GET/DELETE /api/v1/machines/:id/screen) and the screen share page (/screen/:token), for
 * the owner signed in as themselves only — never an agent, a watch or another service.
 *
 *   start(device, subject, principal, { seconds, fps, desk })  a new key for the machine's stream (domain.machines.screen),
 *                                                         then screen_stream start to the machine with the WHIP URL
 *                                                         and key → { streaming, seconds, fps, until, desk }; desk
 *                                                         `private` shows the machine's private desk (contracts
 *                                                         0.214.0, Link v0.15.0) instead of the owner's own screen
 *   state(device, subject)                                → { live, signaling_url, state, stream } (the session's viewer
 *                                                         URL once the machine is publishing; `state` the machine's own
 *                                                         telemetry: live or off)
 *   stop(device, subject, principal)                      screen_stream stop to the machine (when online) and the
 *                                                         stream's key retired with its session → { stopped }
 *   hold(device, subject, principal, take, { desk })      "Take over" / "Give back" (plan item 22, Link #293):
 *                                                         screen_stream take or give for the desk on show, so the
 *                                                         agent's browser steps there wait for the person → { held, desk }
 *
 * OpenVibe Link's computer plugin captures the frames and its core publishes them (Link v0.12.0, docs/computer.md).
 */
const { BotError } = require('./util');

const SECONDS = { min: 30, max: 1800, default: 600 };
const DESK = /^(main|private|desk-[a-z0-9][a-z0-9-]{0,23})$/;
const ACTIONS = new Set(['click', 'double_click', 'right_click', 'move', 'scroll', 'type', 'key']);

/** A person's mouse or keyboard action on a shown screen, as bot.command@1 input takes it (share links and the owner). */
function inputValue(value) {
    const v = value && typeof value === 'object' ? value : {};
    if (!ACTIONS.has(v.action)) throw new BotError(422, 'bot.invalid_input', `action is one of ${[...ACTIONS].join(', ')}`);
    const out = { action: v.action };
    if (['click', 'double_click', 'right_click', 'move', 'scroll'].includes(v.action) && v.x != null) {
        for (const k of ['x', 'y', 'width', 'height']) {
            const n = Math.round(Number(v[k]));
            if (!Number.isFinite(n) || n < 0 || n > 10000) throw new BotError(422, 'bot.invalid_input', `${k} is a position in the picture`);
            out[k] = n;
        }
    }
    if (v.action === 'scroll') out.dy = Math.max(-50, Math.min(50, Math.round(Number(v.dy) || 0)));
    if (v.action === 'type') out.text = String(v.text || '').slice(0, 500);
    if (v.action === 'key') out.keys = String(v.keys || '').slice(0, 40);
    return out;
}
const FPS = { min: 1, max: 5, default: 2 };
// Who holds a desk now, as the machine last answered: kept in machine_desk_holds (migrations/0059), so the live screen's
// state says so after a reload and after Bot restarts, while the machine still holds it. A new or stopped screen ends
// every hold (the Link gives the desk back then), and none outlives the longest screen.
const PENDING = new Set();     // one press at a time per desk (this process; the API and the page share it)
const heldKey = (deviceId, desk) => `${deviceId}|${desk}`;

function whole(v, { min, max, default: dflt }, name) {
    if (v == null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new BotError(422, 'bot.invalid_input', `${name} is a whole number from ${min} to ${max}`);
    return n;
}

function createMachineScreen({ domain, hub, now = () => Date.now() }) {
    const unavailable = () => new BotError(503, 'bot.unavailable', 'machines are not connected here');
    // The desk each machine's live screen shows (this process): the owner's input goes there, never to another screen.
    const shown = new Map();
    const owner = (subject) => ({ kind: 'user', sub: subject });
    const rate = new Map();
    const db = domain && domain.db;
    const holds = {
        async has(deviceId, desk) {
            return !!(await db.maybe('SELECT 1 AS held FROM machine_desk_holds WHERE device_id = $1 AND desk = $2 AND expires_at > $3', [deviceId, desk, new Date(now())]));
        },
        async set(deviceId, desk, held) {
            if (!held) return void await db.query('DELETE FROM machine_desk_holds WHERE device_id = $1 AND desk = $2', [deviceId, desk]);
            await db.query(`INSERT INTO machine_desk_holds (device_id, desk, expires_at) VALUES ($1, $2, $3)
                ON CONFLICT (device_id, desk) DO UPDATE SET expires_at = EXCLUDED.expires_at`, [deviceId, desk, new Date(now() + SECONDS.max * 1000)]);
        },
        async drop(deviceId) {
            await db.query('DELETE FROM machine_desk_holds WHERE device_id = $1 OR expires_at <= $2', [deviceId, new Date(now())]);
        },
    };
    return {
        DESK,
        limits: { SECONDS, FPS },
        async start(device, subject, principal, opts = {}) {
            if (!hub) throw unavailable();
            const seconds = whole(opts.seconds, SECONDS, 'seconds');
            const fps = whole(opts.fps, FPS, 'fps');
            const desk = opts.desk == null || opts.desk === '' ? 'main' : String(opts.desk);
            if (!DESK.test(desk)) throw new BotError(422, 'bot.invalid_input', 'desk is main, private or desk-<name>');
            if (!hub.isOnline(device.id)) throw new BotError(409, 'bot.device_offline', 'the machine is offline');
            // Before any key is made: the machine says whether it can (Link v0.12.0's computer plugin, a capture tool).
            const offered = hub.computerOf(device.id);
            // The person's own screen needs a live capture of it; a desk's is the desk's own (desk.screen, below): a desk
            // host has no screen of its own to show, only its desks.
            if (desk === 'main' && !(offered && offered.screen && offered.screen.stream === true)) {
                throw new BotError(409, 'bot.computer_off', 'this machine does not show its screen live: it needs OpenVibe Link v0.12.0 or newer, with the computer plugin running in your graphical session');
            }
            if (desk !== 'main' && !(offered && offered.desk && offered.desk.screen)) {
                throw new BotError(409, 'bot.computer_off', 'this machine has no private desk to show: it needs OpenVibe Link v0.15.0 or newer on Linux, with Xvfb and allow_desk on');
            }
            if (desk !== 'main' && desk !== 'private' && offered.desk.named !== true) {
                throw new BotError(409, 'bot.computer_off', 'this machine runs one desk only (private): several named desks need OpenVibe Link v0.19.0 or newer');
            }
            // On the owner's OpenVibe Live channel (the Desks plan's D8): a desk only, never their own screen, on a public
            // stream of its own that OpenRestream links to their channel; refused with Live's reason when it cannot be.
            const live = opts.live === true;
            if (live && desk === 'main') throw new BotError(422, 'bot.live_desk_only', 'only a desk goes on your Live channel, never your own screen');
            const key = live ? await domain.machines.screen.liveKey(device, subject) : await domain.machines.screen.key(device, subject);
            if (live && !key.live.linked) {
                throw new BotError(409, key.live.code || 'bot.live_refused', key.live.reason || 'OpenVibe Live did not take the desk: sign in to openvibe.live once, then try again');
            }
            const r = await hub.machineScreen(device.id, principal, subject, { action: 'start', whip_url: key.whipUrl, publish_key: key.key, seconds, fps, ...(desk !== 'main' ? { desk } : {}) });
            if (r.result !== 'ack') {
                const code = r.code || (r.result === 'expired' ? 'bot.device_timeout' : 'bot.device_refused');
                const status = r.result === 'refused' ? (code === 'bot.computer_off' || code === 'bot.device_offline' ? 409 : 422) : r.result === 'expired' ? 504 : 409;
                throw new BotError(status, code.startsWith('bot.') ? code : 'bot.device_refused', `the machine did not start showing its screen: ${r.reason || r.result}`.slice(0, 300));
            }
            const data = r.data && typeof r.data === 'object' ? r.data : {};
            const until = Number.isFinite(data.until_ms) ? new Date(data.until_ms).toISOString() : new Date(now() + seconds * 1000).toISOString();
            shown.set(device.id, desk);
            await holds.drop(device.id);
            return { streaming: true, seconds, fps, until, desk, ...(live ? { live: { channel_url: key.live.channel_url } } : {}) };
        },
        async state(device, subject, opts = {}) {
            const sensors = hub ? ((hub.deviceState(device.id).telemetry || {}).sensors || {}) : {};
            const state = sensors.computer_screen_stream === 'live' ? 'live' : 'off';
            const url = state === 'live' ? await domain.machines.screen.live(device, subject) : null;
            // Held only while the screen is live: a screen that ended by its time gave the desk back on the machine.
            const desk = opts.desk || shown.get(device.id) || 'main';
            const held = state === 'live' && desk !== 'main' && await holds.has(device.id, desk);
            return { live: !!url, signaling_url: url, state, online: !!(hub && hub.isOnline(device.id)), desk, held };
        },
        /**
         * "Take over" (take true) or "Give back" (false) for the desk on show (plan item 22, OpenVibe Link #293): while
         * the person holds it the machine refuses the agent's browser steps there and never stops the desk under them;
         * each take fences the steps that were waiting. Only a desk, never the person's own screen; the machine takes it
         * only while its live screen shows that very desk. One at a time per desk; only the machine's own answer counts.
         */
        async hold(device, subject, principal, take, opts = {}) {
            if (!hub) throw unavailable();
            if (typeof take !== 'boolean') throw new BotError(422, 'bot.invalid_input', 'take is true or false');
            const desk = String(opts.desk || shown.get(device.id) || 'main');
            if (!DESK.test(desk)) throw new BotError(422, 'bot.invalid_input', 'desk is private or desk-<name>');
            if (desk === 'main') throw new BotError(422, 'bot.desk_only', 'only a desk is taken over: on your own screen, your mouse and keyboard already come first');
            if (take && /^desk-/.test(desk) && await domain.deskLeases.get(device.id, desk)) throw new BotError(409, 'bot.desk_leased', 'that desk is held by an OpenVibe.Run session');
            if (!hub.isOnline(device.id)) throw new BotError(409, 'bot.device_offline', 'the machine is offline');
            const k = heldKey(device.id, desk);
            if (PENDING.has(k)) throw new BotError(409, 'bot.command_pending', 'the computer is still answering the last press');
            PENDING.add(k);
            let r;
            try { r = await hub.machineScreen(device.id, principal, subject, { action: take ? 'take' : 'give', desk }); } finally { PENDING.delete(k); }
            if (r.result !== 'ack') {
                if (r.result === 'expired') throw new BotError(504, 'bot.device_timeout', 'the computer did not answer: press again to check');
                // A refusal is Bot's own gate (its code); a nack is the machine's, in its words (a desk not on show, an older Link).
                const code = r.result === 'refused' && r.code && String(r.code).startsWith('bot.') ? r.code : 'bot.device_refused';
                throw new BotError(409, code, `the computer did not do it: ${r.reason || r.code || r.result}`.slice(0, 300));
            }
            const data = r.data && typeof r.data === 'object' ? r.data : {};
            if (typeof data.held !== 'boolean') throw new BotError(502, 'bot.device_refused', 'the computer did not say who holds the desk');
            await holds.set(device.id, desk, data.held);
            return { held: data.held, desk };
        },
        /**
         * The owner's own mouse or keyboard on the screen shown now (Desks plan D4, "Take over"): sent as the owner, so
         * Bot's person-first rule holds an agent off that screen while they use it, and it goes on when they stop.
         */
        async input(device, subject, value) {
            if (!hub) throw unavailable();
            const out = inputValue(value);
            const desk = shown.get(device.id) || 'main';
            if (desk !== 'main') out.desk = desk;
            const recent = (rate.get(device.id) || []).filter((x) => now() - x < 1000);
            if (recent.length >= 8) throw new BotError(429, 'bot.rate_limited', 'slow down a little');
            recent.push(now());
            rate.set(device.id, recent);
            const r = await hub.machineCommand(device.id, owner(subject), subject, { kind: 'input', value: out, ms: 15000 });
            if (r && r.result === 'ack') return { done: true, desk };
            const code = (r && r.code) || 'bot.device_refused';
            throw new BotError(r && r.result === 'expired' ? 504 : 409, code.startsWith('bot.') ? code : 'bot.device_refused', `the computer did not do it: ${(r && (r.reason || r.result)) || 'no answer'}`.slice(0, 300));
        },
        async stop(device, subject, principal) {
            let told = false;
            if (hub && hub.isOnline(device.id)) {
                const r = await hub.machineScreen(device.id, principal, subject, { action: 'stop' });
                told = r.result === 'ack';
            }
            const ended = await domain.machines.screen.end(device, subject);
            shown.delete(device.id);
            if (told) await holds.drop(device.id);
            return { stopped: told || ended };
        },
    };
}

module.exports = { createMachineScreen, inputValue, ACTIONS, SECONDS, FPS, DESK };
