'use strict';
/**
 * The stage for OBS (/stage/overlay/<robot>; 12-10, Maticus: Shrimp Quest was missing from his Kick restream). A
 * Browser source over the camera draws the game live, transparent, with nothing to press: stage-view.js in overlay
 * mode, fed by the same watch socket an anonymous viewer of a public stage gets (wss://…/watch), so what OBS records is
 * what OpenVibe's viewers see, at the same moment. It never sends anything but the join.
 */
(function () {
    const main = document.getElementById('panel');
    const robot = main && main.dataset.robotId;
    if (!robot || !window.OVStage) return;
    const FRAMES = new Set(['stage', 'stage_view', 'stage_result', 'stage_poll', 'robot_state']);
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/watch`;
    let retry = 0;
    function connect() {
        const ws = new WebSocket(url);
        ws.onopen = () => { retry = 0; ws.send(JSON.stringify({ type: 'join', robot_id: robot })); };
        ws.onmessage = (e) => {
            let m;
            try { m = JSON.parse(e.data); } catch { return; }
            if (m && FRAMES.has(m.type)) window.OVStage.onFrame(m);
        };
        // A stream runs for hours: the overlay comes back by itself after a restart or a dropped connection.
        ws.onclose = () => { setTimeout(connect, Math.min(10000, 500 * 2 ** retry++)); };
    }
    connect();
})();
