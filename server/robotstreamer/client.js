'use strict';
/**
 * RobotStreamer's API, as a robot's owner signs in there (moved from OpenVibe.Live's robotstreamer-service.js at
 * 00cd997f; measured on a test robot, 12-28): the token rides in the JSON body, never a header or a URL.
 *
 *   createSeal(keyB64)                       → null without a 32-byte key, else { seal(text, bind), open(sealed, bind) }
 *   createClient({ origin, fetchImpl, now }) → { robotsOf(token, user), page(token, robotId) }
 *     robotsOf: the account's robots [{ id, name }], which only that account's token reads (get_user_settings)
 *     page:     the robot's page { ownerId, ownerName, name, controlUrl } (robot_page_load); its control socket moves
 *
 * At most 30 calls a minute leave this process for RobotStreamer, whoever asks (as Live's rs-outbound-cap.js). A
 * refusal in `error[]` is a refusal even when `status` is true. Errors never carry the token.
 */
const crypto = require('crypto');
const { BotError } = require('../util');

const RS_ORIGIN = 'https://robotstreamer.com';
const WINDOW_MS = 60_000, MAX_CALLS = 30, TIMEOUT_MS = 10_000, MAX_ROBOTS = 100;
const ROBOT_ID = /^[1-9]\d{0,11}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;

/** AES-256-GCM under BOT_ROBOTSTREAMER_KEY, bound to the robot it belongs to: a sealed token opens for that robot only. */
function createSeal(keyB64) {
    const key = Buffer.from(String(keyB64 || ''), 'base64');
    if (key.length !== 32) return null;
    const aad = (bind) => Buffer.from(`openvibe-bot|robotstreamer|${bind}`, 'utf8');
    return {
        seal(text, bind) {
            const iv = crypto.randomBytes(12);
            const c = crypto.createCipheriv('aes-256-gcm', key, iv);
            c.setAAD(aad(bind));
            const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
            return ['v1', iv, c.getAuthTag(), body].map((x) => (typeof x === 'string' ? x : x.toString('base64url'))).join('.');
        },
        open(sealed, bind) {
            const [v, iv, tag, body] = String(sealed || '').split('.');
            if (v !== 'v1' || !iv || !tag || !body) throw new Error('the sealed token is not readable');
            const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
            d.setAAD(aad(bind));
            d.setAuthTag(Buffer.from(tag, 'base64url'));
            return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
        },
    };
}

const accepted = (o) => !!o && typeof o === 'object' && !(Array.isArray(o.error) ? o.error.length : o.error)
    && (o.status == null || o.status === true || o.status === 'ok');
const refused = () => new BotError(422, 'bot.robotstreamer_refused', 'RobotStreamer did not accept this. Check your token and user name, then try again.');

function createClient({ origin, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    const hits = [];
    // A test's fake speaks plain http (config.js allows another origin under NODE_ENV=test only); its socket is ws.
    const socketScheme = /^http:/.test(origin) ? 'ws' : 'wss';
    async function post(path, body) {
        const t = now();
        while (hits.length && t - hits[0] >= WINDOW_MS) hits.shift();
        if (hits.length >= MAX_CALLS) throw new BotError(503, 'bot.robotstreamer_busy', 'RobotStreamer is asked too often right now. Try again in a minute.');
        hits.push(t);
        const away = new BotError(502, 'bot.robotstreamer_unavailable', 'RobotStreamer did not answer. Try again later.');
        let res;
        try {
            res = await fetchImpl(`${origin}${path}`, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify(body),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: RS_ORIGIN, Referer: `${RS_ORIGIN}/` },
            });
        } catch { throw away; }
        if (!res.ok) throw away;
        try { return await res.json(); } catch { throw away; }
    }
    async function robotsOf(token, user) {
        const s = await post('/v1/get_user_settings', { user_name: user, token });
        if (!accepted(s) || !Array.isArray(s.robots)) throw refused();
        const out = [];
        for (const raw of s.robots.slice(0, MAX_ROBOTS)) {
            let r = raw;
            if (typeof raw === 'string') { try { r = JSON.parse(raw); } catch { r = null; } }
            const id = String((r && r.robot_id) ?? '');
            if (ROBOT_ID.test(id)) out.push({ id, name: String(r.robot_name || `Robot ${id}`).slice(0, 80) });
        }
        return out;
    }
    async function page(token, robotId) {
        const p = await post('/v1/robot_page_load', { token, robot_id: robotId, referrer: `${RS_ORIGIN}/robot/${robotId}` });
        if (!accepted(p)) throw refused();
        const t = p.title_data || {};
        const c = p.control_service || {};
        const port = Number(c.port);
        const controlUrl = HOST.test(String(c.host || '')) && Number.isInteger(port) && port > 0 && port < 65536
            ? `${socketScheme}://${c.host}:${port}/echo` : '';
        return { ownerId: String(t.owner_id ?? ''), ownerName: String(t.owner_name ?? ''), name: String(t.robot_name || '').slice(0, 80), controlUrl };
    }
    return { robotsOf, page };
}

module.exports = { createSeal, createClient, RS_ORIGIN, ROBOT_ID, MAX_CALLS };
