'use strict';
/**
 * Crowd mixers on OpenVibe.Design's gallery (plan §H2 stage 3: "Mixers are shared on Design's gallery and remixed").
 *
 *   share({ token, mixer })   the robot's owner shares a mixer that passed its replay: POST <design>/api/v1/gallery/listings
 *                             with their own Network token (Bot is given no power of its own there), the document
 *                             bot.crowd-mixer@1 { name, description, source }, source 'bot', and the listing it remixes
 *   listing(id)               a public listing, read when someone opens "Use on your robot" (Design's /gallery/<slug>)
 *   url(listing)              the listing's page on Design
 *
 * Design shows the code and never runs it; a copy taken from it here must pass its own replay before it drives.
 */
const MIXER_DOC = 'bot.crowd-mixer@1';
const LISTING_ID = /^[A-Za-z0-9_-]{3,120}$/;
const TIMEOUT_MS = 8000;

function createMixerGallery({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const base = String((config.design && config.design.url) || 'https://openvibe.design').replace(/\/+$/, '');
    const publicBase = String((config.design && config.design.publicUrl) || 'https://openvibe.design').replace(/\/+$/, '');

    async function call(method, path, { token = null, body = null } = {}) {
        const res = await fetchImpl(`${base}${path}`, {
            method,
            headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const out = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, out };
    }

    /** { ok: true, listing } or { ok: false, status, reason } (Design's own words when it refused). */
    async function share({ token, mixer }) {
        if (!token) return { ok: false, status: 401, reason: 'Sign in again to share it.' };
        const document = { mixer: MIXER_DOC, name: mixer.name, description: mixer.description || '', source: mixer.source };
        try {
            const r = await call('POST', '/api/v1/gallery/listings', { token, body: { document, source: 'bot', source_id: mixer.id, ...(mixer.remix_of ? { remix_of: mixer.remix_of } : {}) } });
            if (r.ok && r.out && r.out.id) return { ok: true, listing: r.out };
            const reason = r.out && (r.out.detail || r.out.message);
            return { ok: false, status: r.status, reason: reason ? String(reason).slice(0, 300) : `The gallery did not take it (${r.status}).` };
        } catch (e) {
            log.warn(`[Bot] gallery share: ${e.message}`);
            return { ok: false, status: 502, reason: 'OpenVibe.Design did not answer. Try again in a minute.' };
        }
    }

    /** A published mixer listing, or null (not found, not a mixer, Design down). */
    async function listing(id) {
        if (!LISTING_ID.test(String(id || ''))) return null;
        try {
            const r = await call('GET', `/api/v1/gallery/listings/${encodeURIComponent(id)}`);
            const l = r.ok && r.out && (r.out.listing || r.out);
            if (!l || l.kind !== 'mixer' || l.status !== 'published' || !l.document || typeof l.document.source !== 'string') return null;
            return l;
        } catch (e) {
            log.warn(`[Bot] gallery listing ${id}: ${e.message}`);
            return null;
        }
    }

    const url = (l) => `${publicBase}/gallery/${encodeURIComponent((l && (l.slug || l.id)) || '')}`;
    const urlOf = (id) => `${publicBase}/gallery/${encodeURIComponent(id)}`;

    return { share, listing, url, urlOf };
}

module.exports = { createMixerGallery, MIXER_DOC, LISTING_ID };
