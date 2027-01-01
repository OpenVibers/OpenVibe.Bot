'use strict';
/**
 * RobotStreamer buttons (the owner, 2027-01-01: "we will move the support for robotstreamer controls/buttons system in
 * openvibe.bot"; moved from OpenVibe.Live's rs-presses.js at 00cd997f). A robot's owner connects one of their
 * RobotStreamer robots with their token, once; a visitor's press on a button there reaches the robot's control socket,
 * and Bot turns it into what the owner mapped for that button: one step line as routines take it (forward 0.5,
 * press honk, say Hello, stop) or `key <word>`, a key of the robot's stage game.
 *
 *   createRobotStreamer({ config, db, domain, hub, stageGames, fetchImpl, now, log, Socket, waits })
 *     → { enabled, status(robotId), connect(robot, { token, user }), robots(robot), pick(robot, rsRobotId),
 *         map(robot, buttons), remove(robotId), onOnline(robotId), onOffline(robotId), stopAll(), press(robotId, data) }
 *
 * The presser is an anon (principal kind `rs`, role `anon`) with the robot's own limits: one press in 300 ms for each
 * person and ten a second for a robot, through the same gate and audit as everybody's commands. While one press is on
 * its way only the newest waiting one is kept; `stop` is a halt and always goes at once. The presser is known only as a
 * keyed hash of their RobotStreamer id or name, for this process: no chat is read, no name or press is kept.
 * Bot listens only while the robot is online; off without BOT_ROBOTSTREAMER_KEY and in a restore drill.
 */
const crypto = require('crypto');
const WebSocket = require('ws');
const { BotError, iso, json } = require('../util');
const { getProfile } = require('../profiles');
const { parseSteps } = require('../routines');
const { createSeal, createClient, RS_ORIGIN, ROBOT_ID } = require('./client');

const PERSON_MS = 300, PER_SECOND = 10, MAX_BUTTONS = 72;
const STAGE_WORD = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const COMMAND = /^[^<>\r\n]{1,100}$/;
const WAITS = { first: 2000, max: 60_000, steady: 30_000 };
const pepper = crypto.randomBytes(32);   // a presser's key lives as long as this process, and is not a name

function createRobotStreamer({ config, db, domain, hub, stageGames = null, fetchImpl, now = () => Date.now(), log = console, Socket = WebSocket, waits = WAITS }) {
    const seal = createSeal(config.robotstreamer && config.robotstreamer.key);
    const enabled = !!seal && !config.drill;
    const client = createClient({ origin: config.robotstreamer.api, fetchImpl, now });
    const listeners = new Map();   // Bot robot id → its one socket to RobotStreamer
    const off = () => new BotError(503, 'bot.robotstreamer_off', 'RobotStreamer buttons are not set up on this OpenVibe.Bot.');
    const rowOf = (robotId) => db.maybe('SELECT * FROM robotstreamer_links WHERE robot_id = $1', [robotId]);
    const tokenOf = (row) => seal.open(row.token_sealed, row.robot_id);
    const quiet = (e, token) => String((e && e.message) || e).split(token || '\u0000').join('…');

    async function status(robotId) {
        const row = enabled ? await rowOf(robotId) : null;
        return { available: enabled, connected: !!(listeners.get(robotId) || {}).open,
            link: row ? { user: row.rs_user, robot_id: row.rs_robot_id, robot_name: row.rs_robot_name, buttons: json(row.buttons, {}) } : null };
    }
    async function connect(robot, { token, user }) {
        if (!enabled) throw off();
        token = String(token || '').trim(); user = String(user || '').trim();
        if (!token || token.length > 4000 || !/^[^\s<>]{1,60}$/.test(user)) throw new BotError(422, 'bot.invalid_input', 'Give your RobotStreamer token and your user name there.');
        const robots = await client.robotsOf(token, user);
        const at = iso(now());
        await db.query(`INSERT INTO robotstreamer_links (robot_id, token_sealed, rs_user, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
            ON CONFLICT (robot_id) DO UPDATE SET token_sealed = $2, rs_user = $3, rs_robot_id = NULL, rs_robot_name = '', rs_owner_id = '', updated_at = $4`,
        [robot.id, seal.seal(token, robot.id), user, at]);
        stop(robot.id);
        return robots;
    }
    async function robots(robot) {
        if (!enabled) throw off();
        const row = await rowOf(robot.id);
        if (!row) throw new BotError(409, 'bot.robotstreamer_not_connected', 'Connect RobotStreamer first.');
        return client.robotsOf(tokenOf(row), row.rs_user);
    }
    async function pick(robot, rsRobotId) {
        const id = String(rsRobotId || '');
        if (!ROBOT_ID.test(id)) throw new BotError(422, 'bot.invalid_input', 'Choose one of your RobotStreamer robots.');
        const row = await rowOf(robot.id);
        const mine = await robots(robot);
        const chosen = mine.find((r) => r.id === id);
        const page = chosen && await client.page(tokenOf(row), id);
        if (!chosen || (page.ownerName && page.ownerName.toLowerCase() !== row.rs_user.toLowerCase())) {
            throw new BotError(422, 'bot.invalid_input', 'Choose a robot of this RobotStreamer account.');
        }
        // Only the connection this was checked against: a token connected again meanwhile starts over.
        const n = await db.exec('UPDATE robotstreamer_links SET rs_robot_id = $2, rs_robot_name = $3, rs_owner_id = $4, updated_at = $5 WHERE robot_id = $1 AND token_sealed = $6',
            [robot.id, id, page.name || chosen.name, page.ownerId, iso(now()), row.token_sealed]);
        if (!n) throw new BotError(409, 'bot.robotstreamer_changed', 'Your RobotStreamer connection changed meanwhile. Choose your robot again.');
        stop(robot.id);
        await onOnline(robot.id);
    }
    /** The owner's buttons, checked against the robot's own profile: { command: line }. */
    async function map(robot, buttons) {
        if (!enabled) throw off();
        if (!await rowOf(robot.id)) throw new BotError(409, 'bot.robotstreamer_not_connected', 'Connect RobotStreamer first.');
        const profile = (await getProfile(db, robot.profile_id, robot.profile_version) || {}).profile;
        const given = buttons && typeof buttons === 'object' && !Array.isArray(buttons) ? Object.entries(buttons) : [];
        if (given.length > MAX_BUTTONS) throw new BotError(422, 'bot.invalid_input', `At most ${MAX_BUTTONS} buttons do something.`);
        const out = {};
        for (const [command, raw] of given) {
            const line = String(raw || '').trim().replace(/\s+/g, ' ');
            if (!line) continue;
            if (!COMMAND.test(command)) throw new BotError(422, 'bot.invalid_input', 'A RobotStreamer command is 1 to 100 characters, with no < or >.');
            const [w, word, more] = line.split(' ');
            if (w.toLowerCase() === 'key') {
                if (!STAGE_WORD.test(String(word || '').toLowerCase()) || more) throw new BotError(422, 'bot.invalid_input', `"${command}": a stage key is one word, like key up or key a.`);
            } else if (line.toLowerCase() !== 'stop') {
                const { steps } = parseSteps(line, profile);
                if (steps.length !== 1 || steps[0].kind === 'wait') throw new BotError(422, 'bot.invalid_input', `"${command}": one step, like forward 0.5 or press honk.`);
            }
            out[command] = line;
        }
        await db.query('UPDATE robotstreamer_links SET buttons = $2, updated_at = $3 WHERE robot_id = $1', [robot.id, JSON.stringify(out), iso(now())]);
        const l = listeners.get(robot.id);
        if (l) Object.assign(l, { buttons: out, mapped: l.mapped + 1 });   // a dial already reading keeps these
        return out;
    }
    async function remove(robotId) {
        stop(robotId);
        return (await db.exec('DELETE FROM robotstreamer_links WHERE robot_id = $1', [robotId])) > 0;
    }

    // ── Listening: one socket a robot, while it is online ──
    async function onOnline(robotId) {
        if (!enabled || listeners.has(robotId) || !hub.drivingDeviceOf(robotId)) return;
        const l = { robotId, stopped: false, ws: null, open: false, timer: null, wait: waits.first, openedAt: 0, buttons: {}, mapped: 0, rsRobotId: '', people: new Map(), times: [], busy: false, next: null };
        listeners.set(robotId, l);
        await redial(l);
    }
    function stop(robotId) {
        const l = listeners.get(robotId);
        if (!l) return;
        l.stopped = true;
        clearTimeout(l.timer);
        if (l.next) l.next.resolve('replaced');
        if (l.ws) { try { l.ws.close(1000); } catch { /* never opened */ } }
        listeners.delete(robotId);
    }
    function again(l) {
        l.timer = setTimeout(() => redial(l), l.wait);
        if (l.timer.unref) l.timer.unref();
        l.wait = Math.min(l.wait * 2, waits.max);
    }
    /** A failed try (the database, a socket that cannot open) is tried again later, never left stuck. */
    const redial = (l) => dial(l).catch((e) => { log.warn(`[Bot] RobotStreamer ${l.robotId}: ${quiet(e)}`); if (!l.stopped && !l.ws) again(l); });
    async function dial(l) {
        if (l.stopped) return;
        const mapped = l.mapped;
        const row = await rowOf(l.robotId);
        if (l.stopped) return;   // a newer listener may have this robot now
        if (!row || !row.rs_robot_id) return stop(l.robotId);
        let token = '', url = '';
        try { token = tokenOf(row); url = (await client.page(token, row.rs_robot_id)).controlUrl; } catch (e) { log.warn(`[Bot] RobotStreamer ${l.robotId}: ${quiet(e, token)}`); }
        if (l.stopped) return;
        if (!url) return again(l);
        if (l.mapped === mapped) l.buttons = json(row.buttons, {});
        l.rsRobotId = row.rs_robot_id;
        const ws = new Socket(url, { headers: { Origin: RS_ORIGIN } });
        l.ws = ws;
        ws.on('open', () => {
            Object.assign(l, { open: true, openedAt: now() });
            ws.send(JSON.stringify({ type: 'connect', token, robot_id: row.rs_robot_id, owner_id: row.rs_owner_id, sub_type: 'connect-broadcasting' }));
        });
        ws.on('message', (raw) => {
            const text = String(raw);
            if (l.stopped || l.ws !== ws || /^\s*RS_PING/.test(text)) return;
            let data; try { data = JSON.parse(text); } catch { return; }
            press(l.robotId, data).catch((e) => log.warn(`[Bot] RobotStreamer press on ${l.robotId}: ${quiet(e, token)}`));
        });
        ws.on('error', (e) => log.warn(`[Bot] RobotStreamer socket ${l.robotId}: ${quiet(e, token)}`));
        ws.on('close', () => {
            if (l.ws !== ws) return;
            Object.assign(l, { ws: null, open: false });
            if (l.stopped) return;
            // A socket that stayed up a while starts the pauses again; one that drops at once waits longer each time.
            if (l.openedAt && now() - l.openedAt >= waits.steady) l.wait = waits.first;
            l.openedAt = 0;
            again(l);
        });
    }

    // ── A press ──
    /** One message of the control socket → what happened: null (nothing to do), a refusal word, or the command's result. */
    async function press(robotId, data) {
        const l = listeners.get(robotId);
        if (!l || l.stopped || !data || typeof data !== 'object' || data.key_position !== 'down' || String(data.robot_id ?? '') !== l.rsRobotId) return null;
        const command = String(data.command ?? '');
        const line = Object.hasOwn(l.buttons, command) ? l.buttons[command] : null;
        if (!line) return null;   // a command the owner did not map does nothing, as a stranger can send any
        const who = String(data.user_id ?? '0') !== '0' ? `id:${data.user_id}` : `name:${String(data.user ?? '').toLowerCase()}`;
        const person = crypto.createHmac('sha256', pepper).update(`${robotId}|${who}`).digest('base64url').slice(0, 22);
        if (line.toLowerCase() === 'stop') return send(l, person, line);
        const t = now();
        if (t - (l.people.get(person) ?? -Infinity) < PERSON_MS) return 'person';
        while (l.times.length && t - l.times[0] >= 1000) l.times.shift();
        if (l.times.length >= PER_SECOND) return 'robot';
        l.times.push(t);
        l.people.set(person, t);
        if (l.people.size > 1000) for (const [k, at] of l.people) if (t - at >= PERSON_MS) l.people.delete(k);
        return new Promise((resolve) => {
            const job = { person, line, resolve };
            if (!l.busy) return run(l, job);
            if (l.next) l.next.resolve('replaced');   // the newest press wins
            l.next = job;
        });
    }
    async function run(l, job) {
        l.busy = true;
        try { job.resolve(await send(l, job.person, job.line)); } catch (e) { log.warn(`[Bot] RobotStreamer press on ${l.robotId}: ${quiet(e)}`); job.resolve('failed'); }
        const next = l.next;
        l.next = null;
        if (next && !l.stopped) return run(l, next);
        l.busy = false;
    }
    async function send(l, person, line) {
        const robot = await domain.robots.get(l.robotId);
        if (!robot) return 'gone';
        const [w, word] = line.split(' ');
        if (w.toLowerCase() === 'key') {
            if (!stageGames) return 'not-stage';
            const playerId = `rly_rs_${person}`;
            const timeouts = domain.moderation ? domain.moderation.list(robot.id) : {};
            if (l.stopped) return 'stopped';
            const out = await stageGames.chatGame({ robotId: robot.id, playerId, name: 'RobotStreamer viewer', guest: true, role: 'viewer',
                signedIn: false, relay: 'rs', timedOut: !!(timeouts && timeouts[playerId]) }, word.toLowerCase());
            return out && out.handled ? 'stage' : 'not-stage';
        }
        let msg = { kind: 'halt', value: {} };
        if (line.toLowerCase() !== 'stop') {
            const step = parseSteps(line, (await getProfile(db, robot.profile_id, robot.profile_version) || {}).profile).steps[0];
            msg = { kind: step.kind, value: step.value, ...(step.seconds ? { ms: Math.round(step.seconds * 1000) } : {}) };
        }
        if (l.stopped) return 'stopped';   // removed or offline while the robot was read
        const principal = { kind: 'rs', subject: `rs_${person}`, name: 'RobotStreamer' };
        const r = await hub.operatorCommand(robot.id, principal, principal.subject, msg);
        return r.result === 'refused' ? r.code : r.result;
    }

    return { enabled, status, connect, robots, pick, map, remove, onOnline, onOffline: (robotId) => { if (!hub.drivingDeviceOf(robotId)) stop(robotId); },
        stopAll: () => { for (const id of [...listeners.keys()]) stop(id); }, press, _listeners: listeners };
}

module.exports = { createRobotStreamer, PERSON_MS, PER_SECOND };
