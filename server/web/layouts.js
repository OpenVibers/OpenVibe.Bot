'use strict';

/**
 * The person's ui.layout@1 from OpenVibe.Network, for one surface and one device class.
 *
 * The panel reads the active layout server-side before it renders, so a signed-in person never sees the default
 * flash and then their own arrangement. The browser's first-party session cookie is an OpenVibe.Network access
 * token, so the read is the person's own `GET /api/v1/me/layouts/:surface?device=` (the panel is not given any
 * extra account power). A Network that is slow or down leaves the default: the panel still opens and commands
 * still reach the robot. Saving and asking OpenVibe go through Bot's own thin proxies (routes.js), which carry
 * the same cookie, so neither ever reaches the page's script.
 */
const TIMEOUT_MS = 1200;
const WRITE_TIMEOUT_MS = 15000;
const SUGGEST_TIMEOUT_MS = 30000;

function base(config) {
    return String(config.network.url || '').replace(/\/+$/, '');
}

async function call(config, token, method, path, body, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS) {
    const res = await fetchImpl(`${base(config)}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const out = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, out };
}

/** The active layout, or null when the person has not made one (404) or Network cannot answer. */
async function activeLayout({ config, token, surface, device, fetchImpl }) {
    if (!token || !surface || !device) return null;
    try {
        const r = await call(config, token, 'GET', `/api/v1/me/layouts/${encodeURIComponent(surface)}?device=${encodeURIComponent(device)}`, null, fetchImpl);
        if (r.status === 404) return null;
        if (!r.ok) return null;
        const layout = r.out && (r.out.layout || (Array.isArray(r.out.parts) ? r.out : null));
        return layout && typeof layout === 'object' ? layout : null;
    } catch { return null; }
}

/** PUT the active layout. Returns Network's answer ({ layout } or the layout) or throws with a plain reason. */
async function saveLayout({ config, token, surface, device, layout, catalog, fetchImpl }) {
    if (!catalog) throw new Error('the surface catalog is needed to save an arrangement');
    const r = await call(config, token, 'PUT', `/api/v1/me/layouts/${encodeURIComponent(surface)}?device=${encodeURIComponent(device)}`, { catalog, layout }, fetchImpl, WRITE_TIMEOUT_MS);
    if (!r.ok) throw new Error((r.out && (r.out.detail || r.out.error)) || `Network answered ${r.status}`);
    return r.out;
}

/** POST the person's words; Network checks entitlement and forwards to OpenVibe.AI's ui.layout.suggest. */
async function suggestLayout({ config, token, surface, device, words, layout, catalog, fetchImpl }) {
    const body = { words, layout, catalog, device };
    const r = await call(config, token, 'POST', `/api/v1/me/layouts/${encodeURIComponent(surface)}/suggest?device=${encodeURIComponent(device)}`, body, fetchImpl, SUGGEST_TIMEOUT_MS);
    if (!r.ok) throw new Error((r.out && (r.out.detail || r.out.error)) || `Network answered ${r.status}`);
    return r.out;
}

/** Save, then make a share link for that layout (Network's own public read route, made absolute). */
async function shareLayout({ config, token, surface, device, layout, catalog, fetchImpl }) {
    const saved = await saveLayout({ config, token, surface, device, layout, catalog, fetchImpl });
    if (!saved || !saved.id) throw new Error('Network did not return the saved layout');
    const r = await call(config, token, 'POST', `/api/v1/me/layouts/${encodeURIComponent(saved.id)}/share`, {}, fetchImpl, WRITE_TIMEOUT_MS);
    if (!r.ok) throw new Error((r.out && (r.out.detail || r.out.error)) || `Network answered ${r.status}`);
    const url = r.out && r.out.url;
    if (url) { try { r.out.url = new URL(url, base(config) + '/').toString(); } catch { /* relative is still a link */ } }
    return r.out;
}

/** Public Network read: only the token goes into a fixed URL; never send the panel session. */
async function readSharedLayout({ config, catalog, device, link, fetchImpl = globalThis.fetch }) {
    const origin = new URL(base(config)).origin;
    let url;
    try { url = new URL(link); } catch { /* rejected below */ }
    const token = url && url.origin === origin && !url.username && !url.password && !url.search && !url.hash
        && /^\/layouts\/s\/([A-Za-z0-9_-]{24,64})\/?$/.exec(url.pathname);
    if (!token) throw new Error('Paste a Network layout link.');
    const response = await fetchImpl(origin + '/api/v1/layouts/shared/' + token[1], {
        method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) throw new Error('This shared layout is no longer available.');
    if (!response.ok) throw new Error('Network could not read the layout. Try again.');
    const { layout } = await response.json();
    if (!layout || layout.device !== device || !require('openvibe-sdk/ui-layout').validate(catalog, layout).ok) {
        throw new Error('This layout is not for this panel and device.');
    }
    return layout.parts;
}

/** Clear the active layout for this surface/device: Network keeps the saved row, the product draws its default. */
async function resetLayout({ config, token, surface, device, fetchImpl }) {
    const r = await call(config, token, 'POST', `/api/v1/me/layouts/${encodeURIComponent(surface)}/reset?device=${encodeURIComponent(device)}`, {}, fetchImpl, WRITE_TIMEOUT_MS);
    if (r.status === 404) return { ok: true };
    if (!r.ok) throw new Error((r.out && (r.out.detail || r.out.error)) || `Network answered ${r.status}`);
    return { ok: true };
}

module.exports = { activeLayout, saveLayout, suggestLayout, shareLayout, readSharedLayout, resetLayout, TIMEOUT_MS };
