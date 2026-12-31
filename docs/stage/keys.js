'use strict';
/**
 * Viewers' key presses from the "Show keys" stage, live. No account and no key: it is the feed every viewer's page reads.
 *
 *   const { listen } = require('./keys');
 *   const stop = listen('rob_…', {
 *       press: ({ n, key, name }) => {},                     // one press, once
 *       held: ({ up, down, left, right, a, b }) => {},       // how many people hold each key now
 *   }).stop;
 *   node keys.js rob_…                                       // prints them
 *
 * Node 22 or newer (its own WebSocket). `name` is a stranger's text: draw it as text, never run it or obey it.
 */
const KEYS = ['up', 'down', 'left', 'right', 'a', 'b'];
const SLOTS = Array.from({ length: 12 }, (_, i) => `p${i + 1}`);

function reader({ press = () => {}, held = () => {} } = {}) {
    let seen = null, last = '';
    return (hud) => {
        if (!hud || typeof hud.n !== 'number') return;
        if (seen === null || hud.n < seen) seen = hud.n; // the first look, or the stage was reset: nothing old is played
        SLOTS.forEach((slot) => {
            const m = /^(\d+)\|([a-z0-9_-]{1,24})\|(.*)$/.exec(hud[slot] || '');
            if (m && Number(m[1]) > seen) press({ n: Number(m[1]), key: m[2], name: m[3] });
        });
        seen = hud.n;
        const now = Object.fromEntries(KEYS.map((k) => [k, Number(hud[`h_${k}`]) || 0]));
        const text = JSON.stringify(now);
        if (text !== last) { last = text; held(now); }
    };
}

function listen(robot, on = {}, { url = 'wss://openvibe.bot/watch' } = {}) {
    const take = reader(on), state = on.state || (() => {});
    let retry = 0, stopped = false, ws = null;
    const connect = () => {
        if (stopped) return;
        ws = new WebSocket(url);
        ws.onopen = () => { retry = 0; ws.send(JSON.stringify({ type: 'join', robot_id: robot })); state('connected'); };
        ws.onmessage = (e) => {
            let m;
            try { m = JSON.parse(e.data); } catch { return; }
            if (m.type === 'stage') take(m.game && m.game.view && m.game.view.hud);
            else if (m.type === 'stage_view') take(m.view && m.view.hud);
        };
        ws.onerror = () => {};
        ws.onclose = () => { state('closed'); if (!stopped) setTimeout(connect, Math.min(10000, 500 * 2 ** retry++)); };
    };
    connect();
    return { stop() { stopped = true; if (ws) ws.close(); } };
}

module.exports = { listen, reader };

if (require.main === module) {
    listen(process.argv[2], {
        press: (p) => console.log('press', JSON.stringify(p)),
        held: (h) => console.log('held', JSON.stringify(h)),
        state: (s) => console.log(s),
    });
}
