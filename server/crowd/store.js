'use strict';
/**
 * A robot's own crowd mixers (plan §H2 stage 3): saved code (server/crowd/custom.js runs it), named by the owner, and
 * whether it has passed a replay since it was last saved. A mixer goes live only after a replay
 * (POST /robots/:id/crowd-mixers/:mid/replay) and only by the owner's choice (…/use): limits.crowd.style = 'custom'
 * and limits.crowd.mixer = its id.
 *
 *   createMixerStore({ db, now }) → { list, get, create, update, remove, replayed, shared }
 * A mixer may name the gallery listing it was shared as (cleared when its code changes) and the one it was copied from.
 */
const { BotError, prefixedId, iso, text } = require('../util');
const { MAX_CODE } = require('./custom');

const MAX_PER_ROBOT = 20;
const MIXER_ID = /^mix_[0-9A-Za-z_-]{6,64}$/;

function createMixerStore({ db, now = () => Date.now() }) {
    const list = (robotId) => db.many('SELECT * FROM crowd_mixers WHERE robot_id = $1 ORDER BY updated_at DESC', [robotId]);
    const get = (robotId, id) => (MIXER_ID.test(String(id || '')) ? db.maybe('SELECT * FROM crowd_mixers WHERE id = $1 AND robot_id = $2', [id, robotId]) : Promise.resolve(null));

    function clean({ name, description, source } = {}, partial = false) {
        const out = {};
        if (!partial || name !== undefined) {
            out.name = text(name, 'name', 60);
            if (!out.name) throw new BotError(422, 'bot.invalid_mixer', 'name the mixer');
        }
        if (!partial || description !== undefined) out.description = text(description || '', 'description', 300) || '';
        if (!partial || source !== undefined) {
            if (typeof source !== 'string' || !source.trim()) throw new BotError(422, 'bot.invalid_mixer', 'a mixer needs code');
            if (source.length > MAX_CODE) throw new BotError(422, 'bot.invalid_mixer', `a mixer is at most ${MAX_CODE} characters`);
            out.source = source;
        }
        return out;
    }

    async function create(robotId, subject, body, { remixOf = null } = {}) {
        const c = clean(body);
        const n = await db.maybe('SELECT count(*)::int AS n FROM crowd_mixers WHERE robot_id = $1', [robotId]);
        if (n && n.n >= MAX_PER_ROBOT) throw new BotError(409, 'bot.too_many_mixers', `a robot keeps at most ${MAX_PER_ROBOT} mixers`);
        const id = prefixedId('mix', now());
        const at = iso(now());
        const remix = typeof remixOf === 'string' && /^[A-Za-z0-9_-]{3,120}$/.test(remixOf) ? remixOf : null;
        await db.query(`INSERT INTO crowd_mixers (id, robot_id, name, description, source, created_by, remix_of, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`, [id, robotId, c.name, c.description, c.source, subject || null, remix, at]);
        return get(robotId, id);
    }

    /** A new version: saving code clears its replay (it must pass again before it can be used). */
    async function update(robotId, id, body) {
        const had = await get(robotId, id);
        if (!had) return null;
        const c = clean(body, true);
        const name = c.name !== undefined ? c.name : had.name;
        const description = c.description !== undefined ? c.description : had.description;
        const changed = c.source !== undefined && c.source !== had.source;
        const source = changed ? c.source : had.source;
        await db.query(`UPDATE crowd_mixers SET name = $3, description = $4, source = $5, updated_at = $6,
            replayed_at = CASE WHEN $7 THEN NULL ELSE replayed_at END, replay = CASE WHEN $7 THEN NULL ELSE replay END,
            gallery_listing_id = CASE WHEN $7 THEN NULL ELSE gallery_listing_id END
            WHERE id = $1 AND robot_id = $2`, [id, robotId, name, description, source, iso(now()), changed]);
        return get(robotId, id);
    }

    async function remove(robotId, id) {
        return (await db.exec('DELETE FROM crowd_mixers WHERE id = $1 AND robot_id = $2', [id, robotId])) > 0;
    }

    /** A replay's summary, kept when it ran this very version of the code (a save in between leaves it unmarked). */
    async function replayed(robotId, id, source, summary) {
        await db.query(`UPDATE crowd_mixers SET replayed_at = $4, replay = $5::jsonb WHERE id = $1 AND robot_id = $2 AND source = $3`,
            [id, robotId, source, iso(now()), JSON.stringify(summary)]);
        return get(robotId, id);
    }

    /** The gallery listing this very version of the code was shared as. */
    async function shared(robotId, id, source, listingId) {
        await db.query('UPDATE crowd_mixers SET gallery_listing_id = $4 WHERE id = $1 AND robot_id = $2 AND source = $3', [id, robotId, source, String(listingId).slice(0, 120)]);
        return get(robotId, id);
    }

    return { list, get, create, update, remove, replayed, shared };
}

/** What the API shows: never the creator's subject. */
function presentMixer(m) {
    if (!m) return null;
    const replay = m.replay && typeof m.replay === 'object' ? m.replay : null;
    return { id: m.id, name: m.name, description: m.description || '', source: m.source,
        replayed_at: m.replayed_at ? iso(new Date(m.replayed_at).getTime()) : null, replay_ok: !!(replay && replay.ok), replay,
        gallery_listing_id: m.gallery_listing_id || null, remix_of: m.remix_of || null,
        created_at: iso(new Date(m.created_at).getTime()), updated_at: iso(new Date(m.updated_at).getTime()) };
}

module.exports = { createMixerStore, presentMixer, MIXER_ID, MAX_PER_ROBOT };
