'use strict';
/**
 * A recorded game played back (games.play: pretend viewers in the sandbox, nobody watching), in the stage's own
 * renderer (stage-view.js, in overlay mode), so a recording looks exactly as the stream would. The Stage page's Try it
 * hands it the recording: postMessage { type: 'ov-stage-replay', play } from this site only. A stage game on the
 * gallery (data-listing) fetches its own: /stage/gallery/<listing>/play.json. It loops; it takes no moves (a recording
 * has no one to send them to).
 */
(function () {
    const V = window.OVStage;
    if (!V) return;
    V.connect(() => {});
    const tag = document.querySelector('[data-replay-status]');
    let rec = null; let i = 0; let tick = 0; let again = 0;
    function stageFrame(r) {
        return {
            type: 'stage', polls: {}, you: null, tools: false, owner: false, now: Date.now(),
            elements: [{ id: 'play', kind: 'game', name: r.game.name, props: { styles: r.styles || {} }, place: {}, visible: 'everyone', enabled: true }],
            game: { ...r.game, view: null, n: 0 },
        };
    }
    function step() {
        if (i >= rec.frames.length) { clearInterval(tick); again = setTimeout(start, 1200); return; }
        const view = rec.frames[i];
        i += 1;
        if (view) V.onFrame({ type: 'stage_view', element: 'play', n: i, view });
        if (tag) tag.textContent = `Played by pretend viewers · ${Math.floor(i / (rec.hz || 10))} s`;
    }
    function start() {
        clearInterval(tick); clearTimeout(again);
        i = 0;
        V.onFrame(stageFrame(rec));
        tick = setInterval(step, 1000 / (rec.hz || 10));
    }
    function play(r) {
        if (!r || !r.game || !Array.isArray(r.frames) || !r.frames.length) return;
        rec = r;
        start();
    }
    window.addEventListener('message', (e) => {
        if (e.origin !== location.origin || !e.data || e.data.type !== 'ov-stage-replay') return;
        play(e.data.play);
    });
    window.OVStageReplay = { play };
    const listing = document.querySelector('[data-listing]');
    if (listing) {
        if (tag) tag.textContent = 'Pretend viewers are playing it…';
        fetch(`/stage/gallery/${encodeURIComponent(listing.getAttribute('data-listing'))}/play.json`, { credentials: 'omit' })
            .then((r) => r.json())
            .then((r) => {
                if (r && r.frames && r.frames.length) play(r);
                if (tag && r && !r.ok) tag.textContent = r.error ? `It broke when played: ${r.error}` : 'It did not play here.';
            })
            .catch(() => { if (tag) tag.textContent = 'It did not load. Try again in a minute.'; });
    }
})();
