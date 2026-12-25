'use strict';
/**
 * Stage games on OpenVibe.Design's gallery (the stage plan's "a gallery: install and remix"), beside the robot mixers
 * (server/crowd/gallery.js). Design lists and shows; Bot runs.
 *
 *   share({ token, doc, sourceId, remixOf })  the robot's owner shares their game: POST <design>/api/v1/gallery/listings
 *                                             with their own Network token (Bot is given no power of its own there),
 *                                             the document bot.stage-game@1 { name, description, source, props, assets },
 *                                             source 'bot', and the listing it remixes
 *   listing(id)                               a published game listing, or null (not found, not a game, Design down)
 *   search({ q })                             published games, newest first (the Stage page's "From the gallery")
 *   url(listing)                              the listing's page on Design
 *   art()                                     can Stage art be made now? GET <design>/api/v1/stage-art, Design's owner
 *                                             gate (plan 368: a switch, an approved model, a daily budget, all off by
 *                                             default) → { available: true } or { available: false, code, reason }.
 *                                             Anything but a plain yes (Design down, a broken answer) is a no.
 *   picture({ token, prompt })                one picture for the owner's stage: POST <design>/api/v1/stage-art/picture
 *                                             with their own Network token. Design checks the gate, prices it, keeps it
 *                                             within the budget and makes it; Bot then fetches the picture (public
 *                                             HTTPS only) → { ok: true, bytes, credit } or { ok: false, status, code,
 *                                             reason } with Design's own words.
 *
 * Design shows the code as text and never runs it; a copy taken here is checked again before it plays.
 */
const { fetchPublic } = require('../net/fetch-public');

const GAME_DOC = 'bot.stage-game@1';
const LISTING_ID = /^[A-Za-z0-9_-]{3,120}$/;
const TIMEOUT_MS = 8000;
const ART_TIMEOUT_MS = 4000;
const ART_CODE = /^[a-z][a-z_]{0,39}$/;
const ART_DOWN = Object.freeze({ available: false, code: 'unavailable', reason: 'OpenVibe.Design did not answer, so Make art is off for now.' });
// Longer than Design's own worst case (a free quote, then the make, each up to its 120 s AI deadline): giving up first
// would lose a picture Design made and counted.
const PICTURE_TIMEOUT_MS = 300_000;
const PICTURE_MAX_BYTES = 1024 * 1024;

function createStageGallery({ config, fetchImpl = globalThis.fetch, fetchUrl = fetchPublic, log = console } = {}) {
    const base = String((config.design && config.design.url) || 'https://openvibe.design').replace(/\/+$/, '');
    const publicBase = String((config.design && config.design.publicUrl) || 'https://openvibe.design').replace(/\/+$/, '');

    async function call(method, path, { token = null, body = null, timeoutMs = TIMEOUT_MS } = {}) {
        const res = await fetchImpl(`${base}${path}`, {
            method,
            headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(timeoutMs),
        });
        const out = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, out };
    }
    const isGame = (l) => l && l.kind === 'game' && l.status === 'published' && l.document && l.document.game === GAME_DOC && typeof l.document.source === 'string';

    /** { ok: true, listing } or { ok: false, status, reason } (Design's own words when it refused). */
    async function share({ token, doc, sourceId = null, remixOf = null }) {
        if (!token) return { ok: false, status: 401, reason: 'Sign in again to share it.' };
        try {
            const r = await call('POST', '/api/v1/gallery/listings', { token, body: { document: { game: GAME_DOC, ...doc }, source: 'bot', ...(sourceId ? { source_id: sourceId } : {}), ...(remixOf ? { remix_of: remixOf } : {}) } });
            if (r.ok && r.out && r.out.id) return { ok: true, listing: r.out };
            const reason = r.out && (r.out.detail || r.out.message);
            return { ok: false, status: r.status, reason: reason ? String(reason).slice(0, 300) : `The gallery did not take it (${r.status}).` };
        } catch (e) {
            log.warn(`[Bot] stage gallery share: ${e.message}`);
            return { ok: false, status: 502, reason: 'OpenVibe.Design did not answer. Try again in a minute.' };
        }
    }

    async function listing(id) {
        if (!LISTING_ID.test(String(id || ''))) return null;
        try {
            const r = await call('GET', `/api/v1/gallery/listings/${encodeURIComponent(id)}`);
            const l = r.ok && r.out && (r.out.listing || r.out);
            return isGame(l) ? l : null;
        } catch (e) {
            log.warn(`[Bot] stage gallery listing ${id}: ${e.message}`);
            return null;
        }
    }

    /** → { ok, listings: [{ id, slug, name, summary, by, installs, remix_of, url }] } */
    async function search({ q = '' } = {}) {
        try {
            const qs = new URLSearchParams({ kind: 'game', ...(q ? { q: String(q).slice(0, 120) } : {}) });
            const r = await call('GET', `/api/v1/gallery/listings?${qs}`);
            if (!r.ok || !r.out || !Array.isArray(r.out.listings)) return { ok: false, listings: [], reason: 'OpenVibe.Design did not answer. Try again in a minute.' };
            return {
                ok: true,
                listings: r.out.listings.filter(isGame).slice(0, 60).map((l) => ({
                    id: l.id, slug: l.slug, name: l.name, summary: l.summary || '', by: (l.author && l.author.name) || 'A maker',
                    installs: Number(l.installs) || 0, remix_of: l.remix_of || null, url: url(l),
                    modules: Array.isArray(l.document && l.document.modules) ? l.document.modules : (Array.isArray(l.modules) ? l.modules : []),
                })),
            };
        } catch (e) {
            log.warn(`[Bot] stage gallery search: ${e.message}`);
            return { ok: false, listings: [], reason: 'OpenVibe.Design did not answer. Try again in a minute.' };
        }
    }

    const url = (l) => `${publicBase}/gallery/${encodeURIComponent((l && (l.slug || l.id)) || '')}`;
    const origin = () => { try { return new URL(publicBase).origin; } catch { return 'https://openvibe.design'; } };

    /** Design's own words when it says no; never a token, and never the model or the money (Design does not send them). */
    async function art() {
        try {
            const r = await call('GET', '/api/v1/stage-art', { timeoutMs: ART_TIMEOUT_MS });
            const o = r.out;
            if (!r.ok || !o || typeof o !== 'object' || typeof o.available !== 'boolean') return { ...ART_DOWN };
            if (o.available === true) return { available: true };
            const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim().slice(0, 200) : 'Make art is off.';
            return { available: false, code: typeof o.code === 'string' && ART_CODE.test(o.code) ? o.code : 'off', reason };
        } catch (e) {
            log.warn(`[Bot] stage art status: ${e.message}`);
            return { ...ART_DOWN };
        }
    }

    /**
     * Design decides and counts the money; Bot only asks as the person and keeps what comes back. Only a 201 with a
     * picture is a picture: an error, a broken answer or no answer is a refusal, never a success.
     */
    async function picture({ token, prompt }) {
        if (!token) return { ok: false, status: 401, code: 'sign_in', reason: 'Sign in again to make a picture.' };
        let r;
        try {
            r = await call('POST', '/api/v1/stage-art/picture', { token, body: { prompt }, timeoutMs: PICTURE_TIMEOUT_MS });
        } catch (e) {
            log.warn(`[Bot] stage art picture: ${e.message}`);
            return { ok: false, status: 504, code: 'unavailable', reason: 'OpenVibe.Design did not answer. If the picture was made, its price stays counted, so wait a few minutes before you try again.' };
        }
        const o = r.out && typeof r.out === 'object' ? r.out : null;
        const m = r.status === 201 && o && o.ok === true && Array.isArray(o.media) ? o.media[0] : null;
        if (m && typeof m.url === 'string') {
            const credit = typeof m.credit === 'string' ? m.credit.slice(0, 120) : null;
            try {
                return { ok: true, bytes: (await fetchUrl(m.url, { maxBytes: PICTURE_MAX_BYTES, timeoutMs: 30_000 })).bytes, credit };
            } catch (e) {
                log.warn(`[Bot] stage art picture fetch: ${e.message}`);
                return { ok: false, status: 502, code: 'not_kept', reason: `The picture was made, but Bot could not get it (${e.message}). It is at ${m.url.slice(0, 300)}` };
            }
        }
        if (r.ok || !o) return { ok: false, status: 502, code: 'unavailable', reason: 'OpenVibe.Design could not make the picture just now. Try again later.' };
        const code = typeof o.code === 'string' ? o.code.replace(/^stage_art\./, '') : '';
        const said = typeof o.reason === 'string' && o.reason.trim() ? o.reason : o.detail;
        return {
            ok: false,
            status: r.status >= 400 && r.status < 600 ? r.status : 502,
            code: ART_CODE.test(code) ? code : 'refused',
            reason: typeof said === 'string' && said.trim() ? said.trim().slice(0, 200) : 'The picture could not be made.',
        };
    }

    return { share, listing, search, url, origin, art, picture };
}

// ── Sharing and taking a game: the same steps for the Stage page, the API, the listing's "Use on your robot" and agents ──
const EXT = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
const SHARED_PROPS = ['options', 'styles', 'sounds', 'settings'];

/** The files a game uses on its stage, by sha256: its characters' sprite sheets and its sounds. */
function filesOf(el) {
    const p = (el && el.props) || {};
    const ids = [];
    for (const st of Object.values(p.styles || {})) if (st && typeof st.asset === 'string') ids.push(st.asset);
    for (const sd of Object.values(p.sounds || {})) if (sd && typeof sd.asset === 'string') ids.push(sd.asset);
    return [...new Set(ids)];
}

/**
 * Share a robot's game as its owner: pretend viewers must play it first (games.play: a game that breaks is not shared),
 * its files are kept on Bot by sha256, and the listing names the one it was taken from. → { ok, listing } or
 * { ok: false, status, reason }
 */
async function shareGame({ gallery, store, stageGames, robot, el, code, token, name, description }) {
    if (!el || el.kind !== 'game') return { ok: false, status: 404, reason: 'There is no game on this stage to share.' };
    if (!code) return { ok: false, status: 422, reason: 'This game has no code to share.' };
    const played = await stageGames.play(code, { seconds: 6, options: el.props && el.props.options });
    if (!played.ok) return { ok: false, status: 422, reason: `It broke when pretend viewers played it: ${played.error}. Fix it first (Try it shows where).` };
    const kept = await store.keepFiles(robot.id, filesOf(el));
    const props = {};
    for (const k of SHARED_PROPS) if (el.props && el.props[k] != null) props[k] = el.props[k];
    const doc = {
        name: String(name || el.name || 'A game').trim().slice(0, 80), description: String(description || '').trim().slice(0, 500),
        source: code, modules: Array.isArray(el.modules) ? el.modules : [], props,
        assets: kept.map((a) => ({ id: a.id, ext: EXT[a.mime] || 'png', name: String(a.name || '').slice(0, 80) })),
    };
    const out = await gallery.share({ token, doc, sourceId: el.id, remixOf: el.remix_of || null });
    if (out.ok) await store.shared(robot.id, el.id, out.listing.id);
    return out;
}

/**
 * Put a listing's game on a robot's stage, as its owner: the code is checked again here, its files copied over, and it
 * replaces the stage's game (whose code stays in its history) or becomes it. → { element, files }
 */
async function useListing({ store, stageGames, robot, subject, listing }) {
    const { BotError } = require('../util');
    const doc = listing.document || {};
    const c = await stageGames.check(String(doc.source || ''));
    if (!c.ok) throw new BotError(422, 'bot.game_failed', `that game does not run here: ${c.error}`);
    const files = await store.takeFiles(robot.id, subject, Array.isArray(doc.assets) ? doc.assets : []);
    const props = {};
    for (const k of SHARED_PROPS) if (doc.props && doc.props[k] != null) props[k] = doc.props[k];
    const name = String(listing.name || doc.name || 'From the gallery').slice(0, 60);
    const had = (await store.list(robot.id)).find((e) => e.kind === 'game');
    const modules = Array.isArray(c.modules) ? c.modules : [];
    const el = had ? await store.update(robot.id, had.id, { name, props, code: doc.source, modules, enabled: true }, subject)
        : await store.create(robot.id, subject, { kind: 'game', name, props, code: doc.source, modules });
    await store.remixed(robot.id, el.id, listing.id);
    await stageGames.changed(robot.id);
    return { element: await store.get(robot.id, el.id), files, replaced: !!had };
}

module.exports = { createStageGallery, shareGame, useListing, filesOf, GAME_DOC, LISTING_ID, ART_DOWN };
