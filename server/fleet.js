'use strict';

/**
 * A machine's coding agents, as its OpenVibe Link reports them (Codes C9c).
 *
 * The Link reads them with OpenVibe.Codes' own logins probe (`openvibe-codes logins --json`, as the machine's user)
 * and sends the reading with every heartbeat (`bot.device-message@1`'s `fleet`): each agent's id, whether it is
 * installed and signed in, and each limit window's label, what it has used of its limit, and when it frees. Bot keeps
 * the latest reading per machine (`devices.fleet`, `devices.fleet_at`) for Codes' Agents page, its router and its MCP.
 *
 * An agent may also carry `credit_expiry` (plan card 59, W3-USAGE-04): promotional API credit that runs out on a date,
 * which the Codes probe reports apart from the windows because nothing comes back when it expires. Bot passes it to
 * Codes as its own list, never as a window: a label, what is left, its currency and when it expires. A grant with no
 * readable expiry is no reading and is dropped.
 *
 * What arrives is bounded here exactly as the Link bounds it before sending, because a frame is whatever the socket
 * says: an agent id shaped like an id, at most 16 agents, at most 10 windows each, a short label and reset time, two
 * finite numbers. A reading never carries a key, a token or an account name, and Bot adds none: it stores what it is
 * sent, and nothing else. `null` means the frame was not a reading at all (not an array) and the last one stands; an
 * empty array is a real answer — the probe ran and found no agents.
 */
const MAX_AGENTS = 16;
const MAX_WINDOWS = 10;
const LABEL_MAX = 40;
const MAX_CREDITS = 10;
const AGENT_ID = /^[a-z0-9-]{1,40}$/;
const CURRENCY = /^[A-Za-z]{3,8}$/;

/** A trimmed string of at most `max` characters, or null when it is not a non-empty string. */
function label(v, max = LABEL_MAX) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return s && s.length <= max ? s : null;
}

function windowOf(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = label(raw.name);
    if (!name) return null;
    const w = { name };
    for (const k of ['used', 'limit']) if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) w[k] = raw[k];
    const resets = label(raw.resets_at);
    if (resets) w.resets_at = resets;
    return w;
}

/** One promotional credit grant: its label, what is left and in what currency, and its expiry (required: a date). */
function creditOf(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const expires = label(raw.expires_at);
    if (!expires || !Number.isFinite(Date.parse(expires))) return null;
    const c = { name: label(raw.name) || 'API credit' };
    if (typeof raw.balance === 'number' && Number.isFinite(raw.balance)) c.balance = raw.balance;
    if (typeof raw.currency === 'string' && CURRENCY.test(raw.currency)) c.currency = raw.currency.toUpperCase();
    c.expires_at = expires;
    return c;
}

function agentOf(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.agent !== 'string' || !AGENT_ID.test(raw.agent)) return null;
    const a = { agent: raw.agent, installed: raw.installed === true, signed_in: raw.signed_in === true };
    if (Array.isArray(raw.windows)) {
        const windows = raw.windows.map(windowOf).filter(Boolean).slice(0, MAX_WINDOWS);
        if (windows.length) a.windows = windows;
    }
    if (Array.isArray(raw.credit_expiry)) {
        const credits = raw.credit_expiry.map(creditOf).filter(Boolean).slice(0, MAX_CREDITS);
        if (credits.length) a.credit_expiry = credits;
    }
    return a;
}

/** The bounded reading a heartbeat carried, or null when it carried none (a non-array `fleet`). */
function sanitize(raw) {
    if (!Array.isArray(raw)) return null;
    const out = [];
    const seen = new Set();
    for (const r of raw) {
        const a = agentOf(r);
        if (!a || seen.has(a.agent)) continue;
        seen.add(a.agent);
        out.push(a);
        if (out.length >= MAX_AGENTS) break;
    }
    return out;
}

// A reading older than this says nothing about now: the Link re-reads every minute and Bot stores it at least once a
// minute while the machine beats (realtime's FLEET_REFRESH_MS), so five missed minutes means the reading stopped.
const STALE_MS = 5 * 60_000;
// A limit window this full takes no new job: the same line as OpenVibe.Codes' router (engine/router.js windowFull).
const FULL_PCT = 95;

/** Is this window full now? Not once its reset has passed; full at FULL_PCT of its limit or more. */
function windowFull(w, now) {
    const resets = w.resets_at ? Date.parse(w.resets_at) : NaN;
    if (Number.isFinite(resets) && resets <= now) return false;
    return typeof w.used === 'number' && typeof w.limit === 'number' && w.limit > 0 && (w.used / w.limit) * 100 >= FULL_PCT;
}

/**
 * Each coding agent of an official machine, for the public machine list (plan 49): installed, signed in, its limit
 * windows, when it was checked, and Ready or why not, so a per-agent choice can offer the machine truthfully. Installed
 * is not signed in, and a stopped or missing reading is never Ready: no reading at all is `agents: null` with a reason
 * (never an empty list, which means the check ran and found none). The stored row is bounded again here, because a
 * row written by an older release is whatever it was then.
 *   readiness(fleet, { checkedAt, online, now }) → { checked_at, why, agents: [{ agent, installed, signed_in, limits,
 *   ready, why }] | null }
 */
function readiness(fleet, { checkedAt = null, online = false, now = Date.now() } = {}) {
    const checked = checkedAt ? new Date(checkedAt).getTime() : NaN;
    const list = sanitize(fleet);
    if (list === null || !Number.isFinite(checked)) return { checked_at: null, why: 'Not checked yet', agents: null };
    const stale = now - checked > STALE_MS;
    const machineWhy = !online ? 'Machine offline' : stale ? 'Not checked in the last 5 minutes' : null;
    const agents = list.map((a) => {
        const limits = a.windows || [];
        const full = limits.find((w) => windowFull(w, now));
        const why = !a.installed ? 'Not installed' : !a.signed_in ? 'Not signed in' : machineWhy
            || (full ? `${full.name} limit full${full.resets_at ? ` until ${full.resets_at}` : ''}` : null);
        return { agent: a.agent, installed: a.installed, signed_in: a.signed_in, limits, ready: !why, why };
    });
    return { checked_at: new Date(checked).toISOString(), why: machineWhy, agents };
}

module.exports = { sanitize, readiness, MAX_AGENTS, MAX_WINDOWS, MAX_CREDITS, LABEL_MAX, STALE_MS, FULL_PCT };
