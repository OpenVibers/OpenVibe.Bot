'use strict';
/**
 * A robot's stage on tape (server/stage/tape.js), drawn over a recording of its stream in the stage's own renderer
 * (stage-view.js, overlay mode), so the game plays back as viewers saw it live. The page around it (OpenVibe.Video's
 * watch page, one of data-parent-origins) hands it the time the video shows:
 *   postMessage({ type: 'ov-stage-time', at: <epoch ms>, playing: true|false, rate: 1 })
 * and the video's size (ov-bot-video, read by stage-view.js). It fetches the pieces around that time itself, holds the
 * last frame between kept ones, and shows what happened (a catch, a splash) only while the video plays on. It takes no
 * moves; with nothing on tape at that time it shows nothing.
 *
 * Live (data-live, /stage/tape/<robot>?live=1: a channel's card on OpenVibe.Live's home): no page hands it a time. It
 * reads the last few seconds (live.json, the same answer for everyone for two seconds) and plays them a few seconds
 * behind, so the card shows the game as it is now over the stream's picture.
 */
(function () {
    const V = window.OVStage;
    const main = document.querySelector('[data-tape]');
    if (!V || !main) return;
    V.connect(() => {});
    const robot = main.getAttribute('data-tape');
    const parents = (main.getAttribute('data-parent-origins') || '').split(' ').filter(Boolean);
    const BEFORE = 30 * 1000; const AFTER = 150 * 1000;
    const live = main.hasAttribute('data-live');
    const LIVE_POLL = 2000; const LIVE_DELAY = 4500;   // behind now: two seconds of polling and two of caching
    // With no game on, every 10 s (12-15: a live channel's card on Live's home asked every 2 s for {"piece":null}; a
    // game found late still shows from its start, its piece carries every frame since).
    const LIVE_IDLE = 10000;
    let skew = 0;

    const pieces = new Map();   // t0 → { t0, hz, head, frames }
    let loaded = null;          // [from, to] already asked for
    let loading = null;
    let at = null; let playing = false; let rate = 1; let told = 0;   // the video's time, as last handed over
    let shown = null;           // { piece t0, frame index } drawn now
    let headKey = '';
    let n = 0;

    function stageFrame(p) {
        const h = p.head || {};
        const game = { ...(h.game || {}), tick_hz: p.hz || 4, view: null, n: 0 };
        return {
            type: 'stage', polls: {}, you: null, tools: false, owner: false, now: Date.now(),
            elements: [{ id: game.element || 'tape', kind: 'game', name: game.name || 'Game', props: { styles: h.styles || {} }, place: h.place || {}, visible: 'everyone', enabled: true }, ...(h.elements || [])],
            game,
        };
    }
    const blank = () => { headKey = ''; shown = null; V.onFrame({ type: 'stage', polls: {}, you: null, tools: false, owner: false, now: Date.now(), elements: [], game: null }); };

    function load(t) {
        if (live) return;
        if (loading || (loaded && t - BEFORE / 2 >= loaded[0] && t + AFTER / 2 <= loaded[1])) return;
        const from = Math.round(t - BEFORE); const to = Math.round(t + AFTER);
        loading = fetch(`/stage/tape/${encodeURIComponent(robot)}/pieces.json?from=${from}&to=${to}`, { credentials: 'omit' })
            .then((r) => (r.ok ? r.json() : { pieces: [] }))
            .then((r) => {
                for (const p of (r && r.pieces) || []) if (p && Array.isArray(p.frames)) pieces.set(p.t0, p);
                // Keep about ten minutes around where the video is.
                for (const k of [...pieces.keys()]) if (Math.abs(k - t) > 10 * 60 * 1000) pieces.delete(k);
                loaded = [from, to];
            })
            .catch(() => { loaded = [from, from]; })
            .then(() => { loading = null; paint(); });
    }

    /** The piece that holds time t: the latest one started at or before it, within its minute (and a little). */
    function pieceAt(t) {
        let best = null;
        for (const p of pieces.values()) if (p.t0 <= t && (!best || p.t0 > best.t0)) best = p;
        if (!best || !best.frames.length) return null;
        // Until the game stopped (end), not only until its view last changed: a still tank still shows.
        const end = Number.isFinite(Number(best.end)) ? Number(best.end) + 1500 : best.frames[best.frames.length - 1].t + 5000;
        return t - best.t0 <= end ? best : null;
    }

    function now() {
        if (live) return Date.now() + skew - LIVE_DELAY;
        return at == null ? null : at + (playing ? (Date.now() - told) * rate : 0);
    }

    function paint() {
        const t = now();
        if (t == null) return;
        load(t);
        const p = pieceAt(t);
        if (!p) { if (headKey) blank(); return; }
        const key = `${p.t0}`;
        if (key !== headKey) { headKey = key; shown = null; V.onFrame(stageFrame(p)); }
        // The last frame at or before t that has a view, and what happened since the one drawn before.
        let i = -1;
        for (let k = 0; k < p.frames.length && p.frames[k].t <= t - p.t0; k++) i = k;
        if (i < 0 || (shown && shown.t0 === p.t0 && shown.i === i)) return;
        let v = null;
        for (let k = i; k >= 0 && !v; k--) v = p.frames[k].v || null;
        if (!v) return;
        const from = shown && shown.t0 === p.t0 && shown.i < i && playing ? shown.i + 1 : i;
        const events = [];
        for (let k = from; k <= i; k++) if (p.frames[k].e) events.push(...p.frames[k].e);
        shown = { t0: p.t0, i };
        n += 1;
        V.onFrame({ type: 'stage_view', element: (p.head && p.head.game && p.head.game.element) || 'tape', n, view: { ...v, events: playing ? events : [] } });
    }

    window.addEventListener('message', (e) => {
        if (e.source !== window.parent || !parents.includes(e.origin)) return;
        const d = e.data || {};
        if (d.type !== 'ov-stage-time') return;
        const t = Number(d.at);
        if (!Number.isFinite(t)) return;
        // A jump (a seek) draws the frame of the new time at once, with none of what happened on the way.
        if (at != null && Math.abs(t - (now() || t)) > 3000) shown = null;
        at = t; playing = d.playing !== false; told = Date.now();
        rate = Number.isFinite(Number(d.rate)) && Number(d.rate) > 0 ? Math.min(4, Number(d.rate)) : 1;
        paint();
    });
    // Between the page's messages (a few a second) the time runs on by itself while the video plays.
    setInterval(() => { if (playing) paint(); }, 100);
    if (live) {
        playing = true;
        let asking = false; let timer = 0;
        const later = (ms) => { clearTimeout(timer); timer = setTimeout(poll, ms); };
        const poll = () => {
            // Hidden: the chain stops here, and coming back asks again.
            if (asking || document.hidden) return;
            asking = true;
            let idle = true;
            fetch(`/stage/tape/${encodeURIComponent(robot)}/live.json`, { credentials: 'omit' })
                .then((r) => (r.ok ? r.json() : null))
                .then((r) => {
                    if (!r) return;
                    if (Number.isFinite(Number(r.now))) skew = Number(r.now) - Date.now();
                    const p = r.piece;
                    if (!p || !Array.isArray(p.frames)) { pieces.clear(); return; }
                    idle = false;
                    const had = pieces.get(p.t0);
                    if (had) {
                        const lastT = had.frames.length ? had.frames[had.frames.length - 1].t : -1;
                        for (const f of p.frames) if (f.t > lastT) had.frames.push(f);
                        had.end = p.end;
                    } else pieces.set(p.t0, { ...p, frames: p.frames.slice() });
                    // A minute or two is plenty for a picture that only ever shows now.
                    for (const k of [...pieces.keys()]) if (k < p.t0 - 2 * 60 * 1000) pieces.delete(k);
                })
                .catch(() => {})
                .then(() => { asking = false; later(idle ? LIVE_IDLE : LIVE_POLL); });
        };
        poll();
        document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    }
    if (window.parent !== window) {
        for (const origin of parents) { try { window.parent.postMessage({ type: 'ov-stage-tape-ready', robot_id: robot }, origin); } catch { /* not that page */ } }
    }
})();
