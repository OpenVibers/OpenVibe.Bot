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
const KEEP = 1024; // lines remembered per run: more than fit in the 30 s between Bot's copies of the game

function reader({ press = () => {}, held = () => {} } = {}) {
    // Each run of numbers (hud.g, new after a reset) keeps the highest number seen and the press id it saw under each of its
    // last KEEP numbers, not only those of its last look: after Bot starts again from an older copy, an old press is known.
    let last = '', at = null, first = true;
    const runs = new Map();
    return (hud) => {
        if (!hud || typeof hud.n !== 'number') return;
        const g = typeof hud.g === 'string' ? hud.g : null;
        let run = runs.get(g);
        if (!run && first) run = { seen: hud.n, lines: new Map() };       // the first look: nothing old is played
        else if (!run && at === null && runs.has(null)) { run = runs.get(null); runs.delete(null); } // took on a g: same numbers
        else if (!run) run = { seen: 0, lines: new Map() };               // a new run: every press kept under it is new
        first = false;
        // n below the highest seen in this run: Bot started again from an older copy (or a game without g was reset),
        // and a press under a number not remembered came after that copy.
        const back = hud.n < run.seen;
        SLOTS.forEach((slot) => {
            // [\s\S], not a dot: a name may hold a line break, and its press still counts.
            // "number.id|key|name": the id is the press's own, so the same viewer's same key under a number used before
            // is still told apart. A game without ids (code copied before this) is told apart by the whole line.
            const m = /^(\d+)(?:\.([a-z0-9]{1,16}))?\|([a-z0-9_-]{1,24})\|([\s\S]*)$/.exec(hud[slot] || '');
            if (!m) return;
            const n = Number(m[1]);
            const id = m[2] !== undefined ? `.${m[2]}` : hud[slot];
            const had = run.lines.get(n);
            // Above the highest seen in this run: new. At or below it with another id under that number, or none when
            // the count went back: numbers came round again, new too.
            if (n > run.seen || (had !== undefined ? had !== id : back)) press({ n, key: m[3], name: m[4] });
            run.lines.delete(n);
            run.lines.set(n, id);
        });
        while (run.lines.size > KEEP) run.lines.delete(run.lines.keys().next().value);
        run.seen = hud.n;
        runs.delete(g);
        runs.set(g, run);
        if (runs.size > 8) runs.delete(runs.keys().next().value); // the oldest runs are forgotten
        at = g;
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
