'use strict';
/**
 * A robot's stage (design ~/openvibe/research-2026-12-03/stage.md): its elements, the pictures its owner uploaded, each
 * signed-in player's kept progress in a game, and each game's last world snapshot. Every element is checked through
 * catalog.cleanElement before it is written; nothing here runs a game (games.js does).
 *
 *   createStageStore({ db, now }) → {
 *     list(robotId), get(robotId, id), create(robotId, subject, body), update(robotId, id, body), remove(robotId, id),
 *     putAsset(robotId, subject, { name, mime, bytes, width, height }), assets(robotId), asset(id), removeAsset(robotId, id),
 *     save(elementId, subject), putSaves(elementId, { [subject]: data }), world(elementId), putWorld(elementId, revision, world),
 *   }
 *   present(element, { code }) → the element as the API and the panel show it
 */
const crypto = require('crypto');
const { BotError, prefixedId, iso } = require('../util');
const { cleanElement } = require('./catalog');

const MAX_ELEMENTS = 40;
const MAX_ASSETS = 60;
// A game's code (12-10, Maticus: Shrimp Quest sat 31 characters under 40,000 and its next loop needs 15-25k more):
// 120,000. The routes that carry it read JSON bodies up to 512 KB (app.js, web/routes.js), so escaped it still fits.
const MAX_CODE = 120000;
const MAX_SAVE = 4096;
const VERSIONS = 20;   // a game's earlier code versions kept
const MAX_WORLD = 256 * 1024;
const ELEMENT_ID = /^stg_[0-9A-Za-z_-]{6,64}$/;
const ASSET_ID = /^[0-9a-f]{64}$/;

function createStageStore({ db, now = () => Date.now() }) {
    const list = (robotId) => db.many('SELECT * FROM stage_elements WHERE robot_id = $1 ORDER BY created_at, id', [robotId]);
    const get = (robotId, id) => (ELEMENT_ID.test(String(id || '')) ? db.maybe('SELECT * FROM stage_elements WHERE id = $1 AND robot_id = $2', [id, robotId]) : Promise.resolve(null));

    // A game's code (run by Bot) or a custom element's (HTML drawn in a sealed frame, server/stage/mod.js).
    function codeOf(body, kind) {
        if ((kind !== 'game' && kind !== 'mod') || body.code === undefined) return undefined;
        if (body.code === null || body.code === '') return null;
        const what = kind === 'game' ? 'a game' : 'a custom element';
        if (typeof body.code !== 'string') throw new BotError(422, 'bot.invalid_element', `${what}'s code is text`);
        if (body.code.length > MAX_CODE) throw new BotError(422, 'bot.invalid_element', `${what} is at most ${MAX_CODE} characters`);
        return body.code;
    }

    async function create(robotId, subject, body = {}) {
        const c = cleanElement(body);
        const n = await db.maybe('SELECT count(*)::int AS n FROM stage_elements WHERE robot_id = $1', [robotId]);
        if (n && n.n >= MAX_ELEMENTS) throw new BotError(409, 'bot.too_many_elements', `a stage holds at most ${MAX_ELEMENTS} elements`);
        if (c.kind === 'game') {
            const games = await db.maybe("SELECT count(*)::int AS n FROM stage_elements WHERE robot_id = $1 AND kind = 'game'", [robotId]);
            if (games && games.n >= 1) throw new BotError(409, 'bot.one_game', 'a stage plays one game at a time: change or remove the one it has');
        }
        const code = codeOf(body, c.kind);
        const id = prefixedId('stg', now());
        const at = iso(now());
        await db.query(`INSERT INTO stage_elements (id, robot_id, kind, name, props, place, visible, enabled, code, created_by, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [id, robotId, c.kind, c.name, JSON.stringify(c.props), JSON.stringify(c.place), c.visible, c.enabled, code === undefined ? null : code, subject || null, at]);
        return get(robotId, id);
    }

    /** A change: the revision moves by one when a game's code changes (its world starts again from init). */
    async function update(robotId, id, body = {}, subject = null) {
        const had = await get(robotId, id);
        if (!had) return null;
        const c = cleanElement(body, true, had);
        const code = codeOf(body, had.kind);
        const codeChanged = code !== undefined && code !== had.code;
        // The code this change replaces is kept (the last VERSIONS a game), so it can be seen and restored.
        if (codeChanged && had.code) {
            await db.query(`INSERT INTO stage_code_versions (element_id, revision, code, size, saved_by, saved_at) VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (element_id, revision) DO NOTHING`, [id, had.revision, had.code, had.code.length, subject || null, iso(now())]);
            await db.query(`DELETE FROM stage_code_versions WHERE element_id = $1 AND revision NOT IN
                (SELECT revision FROM stage_code_versions WHERE element_id = $1 ORDER BY revision DESC LIMIT ${VERSIONS})`, [id]);
        }
        // New code is no longer what was shared: sharing again shares it (gallery_listing_id cleared).
        await db.query(`UPDATE stage_elements SET name = $3, props = $4, place = $5, visible = $6, enabled = $7,
            code = CASE WHEN $8 THEN $9 ELSE code END, revision = revision + CASE WHEN $8 THEN 1 ELSE 0 END, updated_at = $10,
            gallery_listing_id = CASE WHEN $8 THEN NULL ELSE gallery_listing_id END
            WHERE id = $1 AND robot_id = $2`,
        [id, robotId, c.name, JSON.stringify(c.props), JSON.stringify(c.place), c.visible, c.enabled, codeChanged, code === undefined ? null : code, iso(now())]);
        return get(robotId, id);
    }

    /** A game's earlier versions, newest first: { revision, size, saved_at } (no code), or one with its code. */
    const versions = (elementId) => db.many('SELECT revision, size, saved_at FROM stage_code_versions WHERE element_id = $1 ORDER BY revision DESC', [elementId])
        .then((rows) => rows.map((r) => ({ revision: r.revision, size: r.size, saved_at: iso(new Date(r.saved_at).getTime()) })));
    const version = (elementId, revision) => db.maybe('SELECT revision, code, size, saved_at FROM stage_code_versions WHERE element_id = $1 AND revision = $2', [elementId, revision]);

    /**
     * Copy another robot's stage here (its owner's call, checked by the API): every element (a game's code with it) and
     * the pictures and sounds of that robot, references between elements moved to the new ids. replace: this stage's own
     * elements go first. → { elements, assets } copied.
     */
    async function copyFrom(fromRobot, toRobot, subject, { replace = false } = {}) {
        const src = await list(fromRobot);
        if (!src.length) throw new BotError(404, 'bot.nothing_to_copy', 'that robot\'s stage is empty');
        return db.tx(async (q) => {
            if (replace) await q.query('DELETE FROM stage_elements WHERE robot_id = $1', [toRobot]);
            const have = await q.maybe('SELECT count(*)::int AS n FROM stage_elements WHERE robot_id = $1', [toRobot]);
            if ((have ? have.n : 0) + src.length > MAX_ELEMENTS) throw new BotError(409, 'bot.too_many_elements', `a stage holds at most ${MAX_ELEMENTS} elements: replace instead, or remove some first`);
            if (src.some((e) => e.kind === 'game')) {
                const games = await q.maybe("SELECT count(*)::int AS n FROM stage_elements WHERE robot_id = $1 AND kind = 'game'", [toRobot]);
                if (games && games.n) throw new BotError(409, 'bot.one_game', 'this stage has a game already: replace it, or remove it first');
            }
            const ids = new Map(src.map((e, i) => [e.id, prefixedId('stg', now() + i)]));
            const move = (v) => {
                let text = JSON.stringify(v);
                for (const [a, b] of ids) text = text.split(a).join(b);
                return JSON.parse(text);
            };
            const at = iso(now());
            for (const e of src) {
                await q.query(`INSERT INTO stage_elements (id, robot_id, kind, name, props, place, visible, enabled, code, created_by, created_at, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
                [ids.get(e.id), toRobot, e.kind, e.name, JSON.stringify(move(e.props || {})), JSON.stringify(move(e.place || {})), e.visible, e.enabled, e.code || null, subject || null, at]);
            }
            const before = await q.maybe('SELECT count(*)::int AS n FROM stage_assets WHERE robot_id = $1', [toRobot]);
            const room = Math.max(0, MAX_ASSETS - (before ? before.n : 0));
            const copied = await q.exec(`INSERT INTO stage_assets (robot_id, id, name, mime, bytes, width, height, size, created_by, created_at)
                SELECT $2, a.id, a.name, a.mime, a.bytes, a.width, a.height, a.size, $3, $4 FROM stage_assets a
                WHERE a.robot_id = $1 AND NOT EXISTS (SELECT 1 FROM stage_assets b WHERE b.robot_id = $2 AND b.id = a.id)
                ORDER BY a.created_at LIMIT $5 ON CONFLICT (robot_id, id) DO NOTHING`, [fromRobot, toRobot, subject || null, at, room]);
            return { elements: src.length, assets: Number(copied) || 0 };
        });
    }

    async function remove(robotId, id) {
        if (!ELEMENT_ID.test(String(id || ''))) return false;
        return (await db.exec('DELETE FROM stage_elements WHERE id = $1 AND robot_id = $2', [id, robotId])) > 0;
    }

    // ── Assets ────────────────────────────────────────────────────────────────────────────────────────────────────
    async function putAsset(robotId, subject, { name, mime, bytes, width, height }) {
        const id = crypto.createHash('sha256').update(bytes).digest('hex');
        const had = await db.maybe('SELECT id FROM stage_assets WHERE robot_id = $1 AND id = $2', [robotId, id]);
        if (!had) {
            const n = await db.maybe('SELECT count(*)::int AS n FROM stage_assets WHERE robot_id = $1', [robotId]);
            if (n && n.n >= MAX_ASSETS) throw new BotError(409, 'bot.too_many_assets', `a stage keeps at most ${MAX_ASSETS} pictures: remove one first`);
            await db.query(`INSERT INTO stage_assets (robot_id, id, name, mime, bytes, width, height, size, created_by, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (robot_id, id) DO NOTHING`,
            [robotId, id, String(name || 'picture').slice(0, 80), mime, bytes, width, height, bytes.length, subject || null, iso(now())]);
        }
        return presentAsset({ id, name, mime, width, height, size: bytes.length });
    }
    const assets = async (robotId) => (await db.many('SELECT id, name, mime, width, height, size, created_at FROM stage_assets WHERE robot_id = $1 ORDER BY created_at', [robotId])).map(presentAsset);
    // A stage's own file, else one a shared game keeps on the gallery (its recording draws it; a copy takes it).
    const asset = (id) => (ASSET_ID.test(String(id || '')) ? db.maybe(`SELECT id, mime, bytes FROM stage_assets WHERE id = $1
        UNION ALL SELECT id, mime, bytes FROM stage_gallery_files WHERE id = $1 LIMIT 1`, [id]) : Promise.resolve(null));
    async function removeAsset(robotId, id) {
        if (!ASSET_ID.test(String(id || ''))) return false;
        return (await db.exec('DELETE FROM stage_assets WHERE robot_id = $1 AND id = $2', [robotId, id])) > 0;
    }

    // ── The gallery (server/stage/gallery.js): what a shared game keeps, and what a copy takes ─────────────────────
    /** The game was shared as listingId (null: not shared, or its code changed since). */
    const shared = (robotId, id, listingId) => db.query('UPDATE stage_elements SET gallery_listing_id = $3 WHERE id = $1 AND robot_id = $2', [id, robotId, listingId || null]);
    /** The game was taken from listingId: sharing it names that listing as the original it remixes. */
    const remixed = (robotId, id, listingId) => db.query('UPDATE stage_elements SET remix_of = $3 WHERE id = $1 AND robot_id = $2', [id, robotId, listingId || null]);
    /** Keep this stage's files ids on the gallery (by sha256, once). → [{ id, mime, name }] the ones it had */
    async function keepFiles(robotId, ids) {
        const want = [...new Set(ids)].filter((x) => ASSET_ID.test(String(x)));
        if (!want.length) return [];
        await db.query(`INSERT INTO stage_gallery_files (id, mime, bytes, width, height, size, created_at)
            SELECT DISTINCT ON (id) id, mime, bytes, width, height, size, $3 FROM stage_assets WHERE robot_id = $1 AND id = ANY($2::text[])
            ON CONFLICT (id) DO NOTHING`, [robotId, want, iso(now())]);
        return db.many('SELECT id, mime, name FROM stage_assets WHERE robot_id = $1 AND id = ANY($2::text[]) ORDER BY created_at', [robotId, want]);
    }
    /** Copy gallery files onto this stage (names from the listing), as far as it has room. → how many were new */
    async function takeFiles(robotId, subject, files) {
        const want = files.filter((f) => f && ASSET_ID.test(String(f.id)));
        if (!want.length) return 0;
        const before = await db.maybe('SELECT count(*)::int AS n FROM stage_assets WHERE robot_id = $1', [robotId]);
        const room = Math.max(0, MAX_ASSETS - (before ? before.n : 0));
        const names = Object.fromEntries(want.map((f) => [f.id, String(f.name || 'From the gallery').slice(0, 80)]));
        const copied = await db.exec(`INSERT INTO stage_assets (robot_id, id, name, mime, bytes, width, height, size, created_by, created_at)
            SELECT $1, g.id, COALESCE(($3::jsonb ->> g.id), 'From the gallery'), g.mime, g.bytes, g.width, g.height, g.size, $4, $5 FROM stage_gallery_files g
            WHERE g.id = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM stage_assets b WHERE b.robot_id = $1 AND b.id = g.id)
            LIMIT $6 ON CONFLICT (robot_id, id) DO NOTHING`, [robotId, want.map((f) => f.id), JSON.stringify(names), subject || null, iso(now()), room]);
        return Number(copied) || 0;
    }

    // ── Saves and worlds ──────────────────────────────────────────────────────────────────────────────────────────
    async function save(elementId, subject) {
        if (!/^usr_/.test(String(subject || ''))) return null;
        const row = await db.maybe('SELECT data FROM stage_saves WHERE element_id = $1 AND subject = $2', [elementId, subject]);
        return row ? row.data : null;
    }
    /** Signed-in players only (usr_…); each at most MAX_SAVE as JSON. → how many were written. */
    async function putSaves(elementId, saves) {
        let n = 0;
        for (const [subject, data] of Object.entries(saves || {})) {
            if (!/^usr_[0-9A-Za-z]{6,64}$/.test(subject) || data == null || typeof data !== 'object') continue;
            const text = JSON.stringify(data);
            if (text.length > MAX_SAVE) continue;
            await db.query(`INSERT INTO stage_saves (element_id, subject, data, updated_at) VALUES ($1, $2, $3, $4)
                ON CONFLICT (element_id, subject) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
            [elementId, subject, text, iso(now())]);
            n++;
        }
        return n;
    }
    const world = (elementId) => db.maybe('SELECT revision, world FROM stage_worlds WHERE element_id = $1', [elementId]);
    async function putWorld(elementId, revision, w) {
        const text = JSON.stringify(w == null ? {} : w);
        if (text.length > MAX_WORLD) return false;
        await db.query(`INSERT INTO stage_worlds (element_id, revision, world, saved_at) VALUES ($1, $2, $3, $4)
            ON CONFLICT (element_id) DO UPDATE SET revision = EXCLUDED.revision, world = EXCLUDED.world, saved_at = EXCLUDED.saved_at`,
        [elementId, revision, text, iso(now())]);
        return true;
    }
    const forgetWorld = (elementId) => db.query('DELETE FROM stage_worlds WHERE element_id = $1', [elementId]);
    // An element's own state (a poll's votes), between viewers and restarts.
    const state = async (elementId) => { const r = await db.maybe('SELECT state FROM stage_element_state WHERE element_id = $1', [elementId]); return r ? r.state : null; };
    async function putState(elementId, value) {
        const text = JSON.stringify(value == null ? {} : value);
        if (text.length > 65536) return false;
        await db.query(`INSERT INTO stage_element_state (element_id, state, updated_at) VALUES ($1, $2, $3)
            ON CONFLICT (element_id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`, [elementId, text, iso(now())]);
        return true;
    }

    return { shared, remixed, keepFiles, takeFiles, copyFrom, versions, version, list, get, create, update, remove, putAsset, assets, asset, removeAsset, save, putSaves, world, putWorld, forgetWorld, state, putState };
}

const EXT = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
function presentAsset(a) {
    return { id: a.id, name: a.name, mime: a.mime, width: a.width, height: a.height, size: a.size, url: `/stage-assets/${a.id}.${EXT[a.mime] || 'png'}`, ...(a.created_at ? { created_at: iso(new Date(a.created_at).getTime()) } : {}) };
}

/** The element as the API, the editor and agents read it; a game's code only for its owner (code: true). */
function present(e, { code = false } = {}) {
    if (!e) return null;
    return {
        id: e.id, kind: e.kind, name: e.name, props: e.props || {}, place: e.place || {}, visible: e.visible, enabled: e.enabled,
        revision: e.revision, updated_at: iso(new Date(e.updated_at).getTime()),
        ...(e.kind === 'game' && code ? { code: e.code || null, gallery_listing_id: e.gallery_listing_id || null, remix_of: e.remix_of || null } : {}),
        ...(e.kind === 'mod' && code ? { code: e.code || null } : {}),
    };
}

/** What a picture's bytes say it is: { mime, width, height } for PNG, WebP or GIF, else null. Never the name or header. */
function sniffImage(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
    if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a && buf.toString('ascii', 12, 16) === 'IHDR') {
        return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const chunk = buf.toString('ascii', 12, 16);
        if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
        if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { mime: 'image/webp', width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
        if (chunk === 'VP8 ') return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    return null;
}

/** What a sound's bytes say it is: { mime } for MP3 (ID3 or a frame sync), OGG or WAV, else null. Never the name. */
function sniffAudio(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    if (buf.toString('ascii', 0, 4) === 'OggS') return { mime: 'audio/ogg' };
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return { mime: 'audio/wav' };
    if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0)) return { mime: 'audio/mpeg' };
    return null;
}

module.exports = { sniffAudio, createStageStore, present, presentAsset, sniffImage, ELEMENT_ID, ASSET_ID, MAX_CODE, EXT };
