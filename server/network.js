'use strict';

/**
 * OpenVibe.Network client.
 *
 *   keys      the Network's RS256 signing keys: openvibe-sdk/auth createNetworkKeys (OV_NETWORK_PUBLIC_KEY pinned,
 *             else the JWKS, retried every 30 s until it loads, refreshed every 15 minutes, a rotation followed on an
 *             unknown kid). They verify service and Link tokens (audience openvibe.bot) and the browser's Network
 *             user JWT, all offline (openvibe-sdk/auth).
 *   nodes     Network's node principals (machines paired for Bot): POST /internal/link-pairings (a pairing
 *             code, BOT_PAIRING_AUTHORITY=network), GET /internal/link-principals/:id, POST …/:id/revoke and
 *             POST /internal/machines/status (the machine's online state, which Network publishes as the
 *             hub's network.machine.online and network.machine.offline events) with Bot's own svc:bot token
 *             (audience openvibe.network, network.link.manage).
 *   identity  Network's people (identity.subject.resolve): resolve a username to a subject and look up the
 *             names of subjects the robot's owner added.
 */
const { createNetworkKeys, verifyUserToken } = require('openvibe-sdk/auth');
const { serviceAuth } = require('openvibe-contracts');
const { BotError } = require('./util');

/** keys.verifyOptions (spread into the openvibe-sdk/auth verifiers), keys.loaded(), keys.start(), keys.stop(), keys.refresh(). */
function createKeyProvider(config, { fetchImpl = globalThis.fetch, log = console } = {}) {
    return createNetworkKeys({ network: config.network.internalUrl, publicKey: config.network.publicKey || null, fetch: fetchImpl, log });
}

/** Offline verification of the Network user JWT (the OAuth half is openvibe-sdk/sso's, in server/web/session.js). */
function createUserAuth(config, keys) {
    /**
     * Claims of a valid user token, or null. openvibe-sdk/auth verifyUserToken refuses service, app and mod principals
     * and typed tokens (a realtime ticket, a FedCM assertion, an export token); a Link token (a machine paired for Bot)
     * is refused here too.
     */
    async function verify(token) {
        if (!token) return null;
        let claims;
        try { claims = await verifyUserToken(String(token), { ...keys.verifyOptions, issuer: config.network.issuer }); } catch { return null; }
        if (typeof claims.sub === 'string' && /^link:/.test(claims.sub)) return null;
        if (claims.actor_type === 'link') return null;
        return claims;
    }
    /**
     * For POST /mcp only: the person's own user token, or a delegated person token naming Bot (SDK 0.187; Network mints one
     * per call for an agent the person granted OpenVibe Bot on their Apps page). Every other route takes only verify().
     */
    async function verifyForMcp(token) {
        if (!token) return null;
        let claims;
        try { claims = await verifyUserToken(String(token), { ...keys.verifyOptions, issuer: config.network.issuer, delegated: { service: 'bot' } }); } catch { return null; }
        if (typeof claims.sub === 'string' && /^link:/.test(claims.sub)) return null;
        if (claims.actor_type === 'link') return null;
        return claims;
    }
    return { verify, verifyForMcp };
}

/**
 * Network's view of a node principal (OpenVibe.Network server/registry/node-principals.js principalView):
 * { principal, node_id, name, owner{kind,subject}, home_cell, status, paired_for{service,ref}|null, … }.
 * get(id) → that view, or null when Network knows no such principal paired by Bot (it answers 404, never 403).
 * revoke(id) → the revoked view, or null for the same 404; idempotent on Network's side.
 * pair({subject, ref}) → { pairing_id, code, expires_at }: a one-time code for the person `subject` to pair a
 * machine for robot `ref` (POST /internal/link-pairings; Network keeps one live code per ref).
 * Any other failure throws 503 bot.network_unavailable.
 */
function createNodePrincipals(config, { fetchImpl = globalThis.fetch } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.link.manage', fetchImpl,
    });
    async function call(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${config.network.internalUrl}${path}`, {
                method, headers: { ...(await tokens.authHeaders()), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            throw new BotError(503, 'bot.network_unavailable', `Network did not answer for the machine: ${e.message}`);
        }
        if (res.status === 401) tokens.invalidate();
        if (res.status === 404 && !body) return null;
        const out = await res.json().catch(() => null);
        if (!res.ok || !out) throw new BotError(503, 'bot.network_unavailable', `Network answered ${res.status} for the machine`);
        return out;
    }
    const principal = (id) => `/internal/link-principals/${encodeURIComponent(id)}`;
    return {
        get: (id) => call('GET', principal(id)),
        revoke: (id) => call('POST', `${principal(id)}/revoke`),
        pair: ({ subject, ref }) => call('POST', '/internal/link-pairings', { owner: { kind: 'user', subject }, ref }),
        // The machine's online state (plan L34): Network publishes it as the hub's machine events.
        status: (body) => call('POST', '/internal/machines/status', body),
    };
}

/**
 * Network's resource registry (plan T14, contracts 0.161.0): Bot reports the worker offers of the machines connected
 * to it — each a user-owned offer naming its owner — as the complete set for source `bot`
 * (POST /internal/resources/report, network.resource.report); an offer missing from a later report is marked down.
 *   report(offers) → Network's answer { source, offers, marked_down }
 * A failure throws 503 bot.network_unavailable.
 */
function createOfferReporter(config, { fetchImpl = globalThis.fetch, path = '/internal/resources/report' } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.resource.report', fetchImpl,
    });
    async function report(offers) {
        let res;
        try {
            res = await fetchImpl(`${config.network.internalUrl}${path}`, {
                method: 'POST', headers: { ...(await tokens.authHeaders()), Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ source: 'bot', offers }), signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            throw new BotError(503, 'bot.network_unavailable', `Network did not answer the offers report: ${e.message}`);
        }
        if (res.status === 401) tokens.invalidate();
        const out = await res.json().catch(() => null);
        if (!res.ok || !out) throw new BotError(503, 'bot.network_unavailable', `Network answered ${res.status} for the offers report${out && out.error ? `: ${out.error}` : ''}`);
        return out;
    }
    return { report };
}

/**
 * Network's plan for one desk session (BOT_DESKS_THROUGH_EXIT, ../machine-network.js throughExit): GET
 * /internal/egress/desk-plans/:session?machine=&desk= with Bot's svc:bot token (audience openvibe.network,
 * network.link.manage). Network answers the plan as the desk host would read it (exit-only when the host keeps its line
 * for its owner), without its credentials: { session_id, machine, desk, exit_only, mode, exit, routes }.
 *   plan({ session, machine, desk }) → that answer, or null for any failure, a timeout or a shape not JSON (no exit then).
 */
function createDeskPlans(config, { fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.link.manage', fetchImpl,
    });
    async function plan({ session, machine, desk }) {
        const q = new URLSearchParams({ machine, desk });
        try {
            const res = await fetchImpl(`${config.network.internalUrl}/internal/egress/desk-plans/${encodeURIComponent(session)}?${q}`, {
                headers: { ...(await tokens.authHeaders()), Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            });
            if (res.status === 401) tokens.invalidate();
            if (!res.ok) return null;
            return await res.json().catch(() => null);
        } catch { return null; }
    }
    return { plan };
}

/**
 * The fast lane's two reads (11-23): does a person follow the owner's channel (Network, network.follows.read: the
 * channel's followers, a page of 200 at a time, kept two minutes per owner), and do they subscribe to it (Billing,
 * billing.entitlement.check as the person, kept five minutes per pair). Either may be absent (no Billing URL): then that
 * lane is never given.
 */
function createLanes(config, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    const net = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.follows.read', fetchImpl,
    });
    const billing = config.billing && config.billing.url ? serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.billing', scope: 'billing.entitlement.check', fetchImpl,
    }) : null;
    const followersOf = new Map();   // owner → { at, set }
    const subs = new Map();          // `${owner}|${subject}` → { at, yes }
    async function getJson(url, headers) {
        const res = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(6000) });
        if (!res.ok) throw new Error(`answered ${res.status}`);
        return res.json();
    }
    async function follows(subject, owner) {
        let hit = followersOf.get(owner);
        if (!hit || now() - hit.at > 120000) {
            const set = new Set();
            let cursor = '';
            for (let page = 0; page < 10; page++) {
                const out = await getJson(`${config.network.internalUrl}/api/v1/follows/channel/${encodeURIComponent(owner)}/followers?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, await net.authHeaders());
                for (const f of (out && (out.items || out.followers)) || []) { const s = f && (f.subject || f.follower || f.id); if (s) set.add(String(s)); }
                cursor = out && out.next_cursor;
                if (!cursor) break;
            }
            hit = { at: now(), set };
            followersOf.set(owner, hit);
            if (followersOf.size > 1000) followersOf.delete(followersOf.keys().next().value);
        }
        return hit.set.has(subject);
    }
    async function subscribes(subject, owner) {
        if (!billing) return false;
        const key = `${owner}|${subject}`;
        const hit = subs.get(key);
        if (hit && now() - hit.at < 300000) return hit.yes;
        const out = await getJson(`${config.billing.url.replace(/\/$/, '')}/api/v1/entitlements/${encodeURIComponent(subject)}?streamer=${encodeURIComponent(owner)}`,
            { ...(await billing.authHeaders()), 'X-OV-Subject': subject });
        const yes = !!(out && (out.active === true || out.entitled === true || (out.entitlement && out.entitlement.active === true)));
        subs.set(key, { at: now(), yes });
        if (subs.size > 20000) subs.delete(subs.keys().next().value);
        return yes;
    }
    return { follows, subscribes };
}

/**
 * Network's notifications as app bot (network.notifications.push): "your turn on <robot> started". push({ subject,
 * type, title, message, url, … }) → Network's answer; a failure throws 503 bot.network_unavailable.
 */
function createNotifier(config, { fetchImpl = globalThis.fetch } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.notifications.push', fetchImpl,
    });
    async function push(notification) {
        let res;
        try {
            res = await fetchImpl(`${config.network.internalUrl}/internal/notifications/push`, {
                method: 'POST', headers: { ...(await tokens.authHeaders()), Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify(notification), signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            throw new BotError(503, 'bot.network_unavailable', `Network did not answer the notification: ${e.message}`);
        }
        if (res.status === 401) tokens.invalidate();
        const out = await res.json().catch(() => null);
        if (!res.ok) throw new BotError(503, 'bot.network_unavailable', `Network answered ${res.status} for the notification${out && out.error ? `: ${out.error}` : ''}`);
        return out;
    }
    return { push };
}

/**
 * Network's identity resolution for people (usernames ↔ subjects), with Bot's own svc:bot token
 * (audience openvibe.network, identity.subject.resolve — Network grants Bot this).
 *   byUsername(name) → GET /internal/identity/resolve?username=<name> → { subject, username, display_name },
 *                     or null when Network knows no such person (a 404 whose problem code is
 *                     identity.subject_not_found).
 *   names(subjectIds) → POST /internal/identity/resolve-batch { subject_ids } → Map(subject → { username,
 *                     display_name }), skipping the ids Network does not know. Answers are cached in memory
 *                     for five minutes, at most 2000 subjects.
 * Any other failure throws 503 bot.network_unavailable.
 */
function createIdentity(config, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl,
    });
    const TTL_MS = 5 * 60 * 1000;
    const MAX_ENTRIES = 2000;
    const cache = new Map();   // subject → { username, display_name, at }
    async function call(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${config.network.internalUrl}${path}`, {
                method, headers: { ...(await tokens.authHeaders()), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            throw new BotError(503, 'bot.network_unavailable', `Network did not answer to resolve a person: ${e.message}`);
        }
        if (res.status === 401) tokens.invalidate();
        const out = await res.json().catch(() => null);
        // Only Network's own "no such person" is null. A 404 from a Network that lacks the route (or any
        // other 404) and a 400 identity.bad_request are an outage, never "no such account".
        if (method === 'GET' && res.status === 404 && out && out.code === 'identity.subject_not_found') return null;
        if (!res.ok || !out) throw new BotError(503, 'bot.network_unavailable', `Network answered ${res.status} for identity`);
        return out;
    }
    function remember(subject, p) {
        if (!subject || !p || typeof p.username !== 'string' || !p.username) return;
        if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
        cache.set(subject, { username: p.username, display_name: typeof p.display_name === 'string' && p.display_name ? p.display_name : p.username, at: now() });
    }
    // identity.subject-projection@1: `subject` is a subject-ref, { type, id } (2026-11-06: Bot read it as a string, so every
    // @name lookup Network answered with a person came back "No OpenVibe account is called @…").
    const subjectId = (subject) => (typeof subject === 'string' ? subject : subject && typeof subject.id === 'string' ? subject.id : null);
    async function byUsername(name) {
        const out = await call('GET', `/internal/identity/resolve?username=${encodeURIComponent(name)}`);
        const subject = out ? subjectId(out.subject) : null;
        if (!subject) return null;
        remember(subject, out);
        return { subject, username: out.username, display_name: out.display_name || out.username };
    }
    async function names(subjectIds, { fresh = false } = {}) {
        const ids = [...new Set((subjectIds || []).filter((s) => typeof s === 'string' && s))];
        const found = new Map();
        const missing = [];
        for (const id of ids) {
            const hit = cache.get(id);
            if (!fresh && hit && now() - hit.at < TTL_MS) found.set(id, { username: hit.username, display_name: hit.display_name });
            else missing.push(id);
        }
        for (let i = 0; i < missing.length; i += 500) {
            const out = await call('POST', '/internal/identity/resolve-batch', { subject_ids: missing.slice(i, i + 500) });
            for (const [subject, p] of Object.entries((out && out.results) || {})) {
                if (!p || typeof p.username !== 'string') continue;
                remember(subject, p);
                found.set(subject, { username: p.username, display_name: p.display_name || p.username });
            }
        }
        return found;
    }
    return { byUsername, names };
}

/**
 * A person's CURRENT AI-activity choice (plan-ai-activity-1217; Network docs/ai-activity-consent.md), with Bot's own
 * svc:bot token (audience openvibe.network, network.ai_activity.read):
 *   showsAiActivity(subjects) → POST /internal/consent/ai-activity/check { subjects } → Map(subject → true|false), true
 *                     only for Network's exact boolean show_ai_activity: true. Never cached: every exit asks again, so a
 *                     switch turned off counts nothing from then on. Any failure (no answer, a non-2xx, a body without
 *                     the subject) throws, and the caller counts nothing.
 */
function createAiActivityConsent(config, { fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.ai_activity.read', fetchImpl,
    });
    async function showsAiActivity(subjects) {
        const asked = [...new Set((subjects || []).filter((s) => typeof s === 'string' && s))];
        if (!asked.length) throw new BotError(422, 'bot.invalid_input', 'no person to ask about');
        let res;
        try {
            res = await fetchImpl(`${config.network.internalUrl}/internal/consent/ai-activity/check`, {
                method: 'POST', headers: { ...(await tokens.authHeaders()), Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ subjects: asked }), signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (e) {
            throw new BotError(503, 'bot.network_unavailable', `Network did not answer the AI activity check: ${e.message}`);
        }
        if (res.status === 401) tokens.invalidate();
        const out = await res.json().catch(() => null);
        if (!res.ok || !out || !out.subjects || typeof out.subjects !== 'object') {
            throw new BotError(503, 'bot.network_unavailable', `Network answered ${res.status} for the AI activity check`);
        }
        const found = new Map();
        for (const subject of asked) {
            const choice = Object.prototype.hasOwnProperty.call(out.subjects, subject) ? out.subjects[subject] : null;
            if (!choice || typeof choice !== 'object') throw new BotError(503, 'bot.network_unavailable', 'Network left a person out of the AI activity check');
            found.set(subject, choice.show_ai_activity === true);
        }
        return found;
    }
    return { showsAiActivity };
}

/** The community AI offers Bot reports (design: "Offer to the network"; Network /internal/ai/offers/report). */
function createAiOfferReporter(config, { fetchImpl = globalThis.fetch } = {}) {
    return createOfferReporter(config, { fetchImpl, path: '/internal/ai/offers/report' });
}

module.exports = { createKeyProvider, createUserAuth, createNodePrincipals, createIdentity, createOfferReporter, createDeskPlans, createAiOfferReporter, createNotifier, createLanes, createAiActivityConsent };
