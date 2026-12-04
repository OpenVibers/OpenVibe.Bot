'use strict';
/**
 * The stage on tape (Maticus, 12-04: "stage games are missing from VODs"). While a game runs, what every viewer saw is
 * kept a few frames a second, in one-minute pieces, so a recording of the stream plays the game back over its video:
 * OpenVibe.Video's watch page frames /stage/tape/<robot> (public/stage-tape.js) and hands it the video's time.
 *
 * A piece holds what is needed to draw it again (the game's look: its characters, art and effects; the elements everyone
 * saw), then the frames. A frame is kept only when the
 * view changed or something happened; the player holds the last one between. The owner turns taping off with the
 * game's settings.tape; pieces go after KEEP_DAYS.
 *
 *   createStageTape({ db, now, log }) → { frame(robotId, elementId, view, head), close(robotId?), pieces(robotId, from, to), prune(days) }
 */
const zlib = require('zlib');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const HZ = 4;                         // frames a second at most (the player eases between them, as live)
const PIECE_MS = 60 * 1000;           // one piece a minute
const KEEP_DAYS = 30;
const MAX_PIECE = 2 * 1024 * 1024;    // gzipped bytes; a bigger piece is not kept (and logged)
const MAX_EVENTS = 40;                // events carried into the next kept frame
const MAX_SPAN = 30 * 60 * 1000;      // the most one read returns

/** Numbers to 3 places: a thousandth of the video is a pixel or two. */
const tight = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 1e3) / 1e3 : x)));

function createStageTape({ db, now = () => Date.now(), log = console }) {
    const open = new Map();   // robot id → { robotId, element, t0, at, frames, text, events, head }
    let writes = Promise.resolve();

    function flush(p) {
        if (!p || !p.frames.length) return writes;
        const ended = p.at || p.t0;
        writes = writes.then(async () => {
            const body = await gzip(Buffer.from(JSON.stringify({ v: 1, hz: HZ, head: p.head, frames: p.frames })));
            if (body.length > MAX_PIECE) { log.warn(`[stage] tape piece for ${p.robotId} is ${body.length} bytes: not kept`); return; }
            await db.query(`INSERT INTO stage_tape (robot_id, started_at, ended_at, element_id, frames, size, body)
                VALUES ($1, to_timestamp($2 / 1000.0), to_timestamp($3 / 1000.0), $4, $5, $6, $7) ON CONFLICT (robot_id, started_at) DO NOTHING`,
            [p.robotId, p.t0, ended, p.element, p.frames.length, body.length, body]);
        }).catch((e) => log.warn(`[stage] tape: ${e.message}`));
        return writes;
    }

    /**
     * A game's view after a turn. head() is called when a piece starts: { game, styles, elements } as a tape player needs
     * them. A view that did not change and brought no events is not kept.
     */
    function frame(robotId, elementId, view, head) {
        const t = now();
        let p = open.get(robotId);
        if (p && (p.element !== elementId || t - p.t0 >= PIECE_MS)) { open.delete(robotId); flush(p); p = null; }
        if (!p) {
            let h = null;
            try { h = head(); } catch (e) { log.warn(`[stage] tape head: ${e.message}`); }
            if (!h) return;
            p = { robotId, element: elementId, t0: t, at: 0, frames: [], text: null, events: [], head: tight(h) };
            open.set(robotId, p);
        }
        const { events = [], ...rest } = view || {};
        if (p.frames.length && t - p.at < 1000 / HZ) {
            // Between kept frames: what happened waits for the next one (a catch, a splash), never lost.
            if (events.length) p.events = [...p.events, ...events].slice(-MAX_EVENTS);
            return;
        }
        const text = JSON.stringify(rest);
        const evs = [...p.events, ...events].slice(-MAX_EVENTS);
        p.events = [];
        if (text === p.text && !evs.length) return;
        p.frames.push({ t: t - p.t0, ...(text !== p.text ? { v: tight(rest) } : {}), ...(evs.length ? { e: tight(evs) } : {}) });
        p.text = text;
        p.at = t;
    }

    /** The game stopped (nobody watching, its code changed, Bot shutting down): its open piece is written. */
    function close(robotId) {
        if (robotId === undefined) { for (const id of [...open.keys()]) close(id); return writes; }
        const p = open.get(robotId);
        open.delete(robotId);
        return flush(p);
    }

    /** The pieces that overlap [from, to] (epoch ms), oldest first, the one still being taped included. */
    async function pieces(robotId, from, to) {
        const a = Number(from); const b = Math.min(Number(to), a + MAX_SPAN);
        if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [];
        const rows = await db.many(`SELECT (extract(epoch FROM started_at) * 1000)::bigint AS t0, body FROM stage_tape
            WHERE robot_id = $1 AND ended_at >= to_timestamp($2 / 1000.0) AND started_at <= to_timestamp($3 / 1000.0)
            ORDER BY started_at LIMIT 40`, [robotId, a, b]);
        const out = [];
        for (const r of rows) {
            try {
                const piece = JSON.parse((await gunzip(r.body)).toString('utf8'));
                out.push({ t0: Number(r.t0), hz: piece.hz, head: piece.head, frames: piece.frames });
            } catch (e) { log.warn(`[stage] tape piece unreadable: ${e.message}`); }
        }
        const p = open.get(robotId);
        if (p && p.frames.length && p.t0 <= b && (p.at || p.t0) >= a && !out.some((x) => x.t0 === p.t0)) out.push({ t0: p.t0, hz: HZ, head: p.head, frames: p.frames.slice() });
        return out;
    }

    /** Pieces older than `days` go. */
    async function prune(days = KEEP_DAYS) {
        await db.query('DELETE FROM stage_tape WHERE ended_at < now() - make_interval(days => $1)', [Math.max(1, Math.round(days))]);
    }

    return { frame, close, pieces, prune, _open: open };
}

module.exports = { createStageTape, HZ, PIECE_MS, KEEP_DAYS };
