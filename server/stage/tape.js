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
 *   createStageTape({ db, now, log }) → { frame(robotId, elementId, view, head), touch(robotId), close(robotId?),
 *     pieces(robotId, from, to), recent(robotId), prune(days) }
 *
 * A piece says how long the game ran (`end`, ms after `t0`), not only when its view last changed: a quiet tank keeps
 * showing as it was until then. Each minute's piece starts with the whole view, even when nothing moved.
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
const LIVE_MS = 8000;                 // a live picture's frames: the last few seconds

/** Numbers to 3 places: a thousandth of the video is a pixel or two. */
const tight = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 1e3) / 1e3 : x)));

function createStageTape({ db, now = () => Date.now(), log = console }) {
    const open = new Map();   // robot id → { robotId, element, t0, at, seen, frames, text, last, events, head }
    let writes = Promise.resolve();

    const endOf = (p) => Math.max(p.at || p.t0, p.seen || p.t0);
    function flush(p) {
        if (!p || !p.frames.length) return writes;
        const ended = endOf(p);
        writes = writes.then(async () => {
            const body = await gzip(Buffer.from(JSON.stringify({ v: 1, hz: HZ, head: p.head, end: ended - p.t0, frames: p.frames })));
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
            p = { robotId, element: elementId, t0: t, at: 0, seen: t, frames: [], text: null, last: null, events: [], head: tight(h) };
            open.set(robotId, p);
        }
        p.seen = t;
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
        const v = text !== p.text ? tight(rest) : null;
        p.frames.push({ t: t - p.t0, ...(v ? { v } : {}), ...(evs.length ? { e: tight(evs) } : {}) });
        if (v) p.last = v;
        p.text = text;
        p.at = t;
    }

    /**
     * A turn whose view did not change: the game is still running as it looks. A minute on, the piece is written and
     * the next one starts with the whole view, so every piece can be drawn on its own.
     */
    function touch(robotId) {
        const p = open.get(robotId);
        if (!p) return;
        const t = now();
        p.seen = t;
        if (t - p.t0 < PIECE_MS || !p.last) return;
        flush(p);
        open.set(robotId, { robotId, element: p.element, t0: t, at: t, seen: t, frames: [{ t: 0, v: p.last }], text: p.text, last: p.last, events: [], head: p.head });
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
                out.push({ t0: Number(r.t0), hz: piece.hz, head: piece.head, end: piece.end, frames: piece.frames });
            } catch (e) { log.warn(`[stage] tape piece unreadable: ${e.message}`); }
        }
        const p = open.get(robotId);
        if (p && p.frames.length && p.t0 <= b && endOf(p) >= a && !out.some((x) => x.t0 === p.t0)) out.push({ t0: p.t0, hz: HZ, head: p.head, end: endOf(p) - p.t0, frames: p.frames.slice() });
        return out;
    }

    /**
     * The game as it is now, for a live picture (a channel's card on OpenVibe.Live's home): the piece being taped, its
     * last LIVE_MS of frames and the whole view before them. With nothing taping, the last piece kept if it ended in
     * the last ten minutes, as a still. The same answer for everyone (it is cached for two seconds).
     */
    async function recent(robotId) {
        const t = now();
        const p = open.get(robotId);
        if (p && p.frames.length) {
            const from = t - p.t0 - LIVE_MS;
            let first = 0;
            for (let k = 0; k < p.frames.length; k++) if (p.frames[k].t < from && p.frames[k].v) first = k;
            return { now: t, piece: { t0: p.t0, hz: HZ, head: p.head, end: endOf(p) - p.t0, frames: p.frames.slice(first) } };
        }
        const row = await db.maybe(`SELECT (extract(epoch FROM started_at) * 1000)::bigint AS t0, body FROM stage_tape
            WHERE robot_id = $1 AND ended_at >= to_timestamp($2 / 1000.0) ORDER BY started_at DESC LIMIT 1`, [robotId, t - 10 * 60 * 1000]);
        if (!row) return { now: t, piece: null };
        try {
            const piece = JSON.parse((await gunzip(row.body)).toString('utf8'));
            const lastV = [...piece.frames].reverse().find((f) => f.v);
            return { now: t, still: true, piece: lastV ? { t0: Number(row.t0), hz: piece.hz, head: piece.head, end: t - Number(row.t0), frames: [{ t: 0, v: lastV.v }] } : null };
        } catch { return { now: t, piece: null }; }
    }

    /** Pieces older than `days` go. */
    async function prune(days = KEEP_DAYS) {
        await db.query('DELETE FROM stage_tape WHERE ended_at < now() - make_interval(days => $1)', [Math.max(1, Math.round(days))]);
    }

    return { frame, touch, close, pieces, recent, prune, _open: open };
}

module.exports = { createStageTape, HZ, PIECE_MS, KEEP_DAYS };
