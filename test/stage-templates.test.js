'use strict';
// More games out of the box (the stage, 12-03): Shrimp Race (tap to race across, rounds that start by themselves, wins
// kept) and Pixel Board (a shared board of lights, a wait between dots, colours and size the owner's). Their rules run
// directly here; then each runs in Bot's own sandbox over a socket, as a viewer plays it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const race = require('../server/stage/templates/shrimp-race');
const board = require('../server/stage/templates/pixel-board');
const { cleanOptionSchema, resolveOptions, cleanView, stylesFromOptions } = require('../server/stage/catalog');

const ctxFor = (game, values = {}) => {
    const schema = cleanOptionSchema(game.meta.options);
    let seed = 7;
    return { random: () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }, settings: { max_players: 40 }, options: resolveOptions(schema, values) };
};
const run = (game, w, ctx, seconds, hz = 10) => { for (let i = 0; i < seconds * hz; i++) game.tick(w, 1 / hz, ctx); };

(async () => {
    await check('Shrimp Race: it starts by itself with enough racers, counts down, the first across wins, the next round follows', () => {
        const ctx = ctxFor(race, { taps: 10, countdown_s: 2, break_s: 3, min_racers: 2 });
        const w = {}; race.init(w);
        race.join(w, { id: 'usr_a', name: 'Ann' }, { style: 'blue' }, { wins: 2 }, ctx);
        run(race, w, ctx, 1);
        assert.strictEqual(w.phase, 'waiting', 'one racer: waiting');
        race.join(w, { id: 'usr_b', name: 'Bo' }, { style: 'gold' }, null, ctx);
        run(race, w, ctx, 0.2);
        assert.strictEqual(w.phase, 'countdown');
        assert.match(race.input(w, { id: 'usr_a' }, { type: 'tap' }, ctx), /Wait for Go/);
        run(race, w, ctx, 2.1);
        assert.strictEqual(w.phase, 'racing');
        for (let i = 0; i < 9; i++) race.input(w, { id: 'usr_b' }, { type: 'tap' }, ctx);
        for (let i = 0; i < 10; i++) race.input(w, { id: 'usr_a' }, { type: 'tap' }, ctx);
        assert.deepStrictEqual([w.phase, w.winner, w.racers.usr_a.wins], ['done', 'usr_a', 3]);
        const v = cleanView(race.view(w, ctx));
        assert.match(v.hud.status, /Ann wins/);
        assert.deepStrictEqual(v.boards.wins.map((r) => [r.name, r.value]), [['Ann', 3]]);
        assert.ok(v.sprites.find((s) => s.id === 'usr_a').glow, 'the winner shines');
        assert.deepStrictEqual(race.saves(w), { usr_a: { wins: 3 }, usr_b: { wins: 0 } });
        run(race, w, ctx, 3.2);
        assert.ok(['waiting', 'countdown'].includes(w.phase) && w.racers.usr_a.pos === 0, 'back to the start for the next round');
        assert.deepStrictEqual(stylesFromOptions(cleanOptionSchema(race.meta.options), ctx.options).map((s) => s.key), ['red', 'blue', 'gold', 'green']);
    });

    await check('Pixel Board: a tap paints its dot in your colour, then you wait; colours, clear, fade and a smaller board', () => {
        const ctx = ctxFor(board, { cols: 10, rows: 6, cooldown_s: 5, fade_min: 1 });
        const w = {}; board.init(w);
        board.join(w, { id: 'usr_a', name: 'Ann' }, { style: 'green' }, { painted: 4 }, ctx);
        assert.strictEqual(board.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.06, y: 0.1 }, ctx), undefined);
        assert.deepStrictEqual(w.cells['0,0'].color, '#4fbf6a');
        assert.match(board.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.5, y: 0.5 }, ctx), /next dot in 5 s/);
        run(board, w, ctx, 5, 2);
        assert.strictEqual(board.input(w, { id: 'usr_a' }, { type: 'color', args: { color: 'purple' } }, ctx), undefined);
        board.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.94, y: 0.89 }, ctx);
        assert.strictEqual(w.cells['9,5'].color, '#9a6fe0');
        assert.match(board.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.99, y: 0.99 }, ctx), /Tap on the board|next dot/);
        let v = cleanView(board.view(w, ctx));
        assert.strictEqual(v.dots.length, 60, 'every dot of a 10 by 6 board, empty ones faint');
        assert.strictEqual(v.players.usr_a.actions.length, 8, 'the eight colours as moves');
        assert.deepStrictEqual(v.boards.painted.map((r) => [r.name, r.value]), [['Ann', 6]]);
        run(board, w, ctx, 61, 2);
        assert.strictEqual(Object.keys(w.cells).length, 0, 'faded after a minute');
        board.owner(w, 'fill', { color: 'red' }, ctx);
        assert.strictEqual(Object.keys(w.cells).length, 60);
        const small = ctxFor(board, { cols: 8, rows: 4 });
        run(board, w, small, 1, 2);
        assert.strictEqual(Object.keys(w.cells).length, 32, 'a smaller board keeps what fits');
        board.owner(w, 'clear', {}, small);
        assert.strictEqual(Object.keys(w.cells).length, 0);
        const big = ctxFor(board, { cols: 48, rows: 27 });
        assert.ok(cleanView(board.view(w, big)).dots.length <= 576, 'never past a view\'s dots');
        assert.strictEqual(board.meta.picker, 'swatch');
    });

    // A step has 20 ms in Bot's sandbox, the view and its words included: a full board of 576 dots with every place to
    // 17 digits went over on a loaded machine, and the join in that step came back "The game skipped a beat".
    await check('Pixel Board: a full board\'s view is small enough for its step, its dots where their cells are', () => {
        const ctx = ctxFor(board);
        const w = {}; board.init(w);
        board.join(w, { id: 'usr_a', name: 'Ann' }, { style: 'red' }, null, ctx);
        board.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.06, y: 0.1 }, ctx);
        const v = board.view(w, ctx);
        assert.strictEqual(v.dots.length, 576, 'the default board is 32 by 18');
        const text = JSON.stringify(v);
        assert.ok(text.length < 40000, `a full board's view is ${text.length} characters`);
        const places = (n) => (String(n).split('.')[1] || '').length;
        assert.ok(v.dots.every((d) => places(d.x) <= 4 && places(d.y) <= 4 && places(d.r) <= 4), JSON.stringify(v.dots[1]));
        const dot = (id) => v.dots.find((d) => d.id === id);
        assert.deepStrictEqual([dot('0,0').x, dot('0,0').y, dot('0,0').color, dot('0,0').r > dot('1,0').r], [0.0641, 0.1028, '#e0533f', true], 'the painted dot is bigger, on its cell');
        assert.deepStrictEqual([dot('31,17').x, dot('31,17').y], [0.9359, 0.8772]);
        const small = board.view(w, ctxFor(board, { cols: 10, rows: 6, grid: false }));
        assert.deepStrictEqual(small.dots.map((d) => [d.id, d.x, d.y]), [['0,0', 0.095, 0.1483]], 'a new size moves the dots; no grid, only painted ones');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const socks = [];
    try {
        await check('each runs in Bot\'s sandbox: a viewer joins, plays, and sees it', async () => {
            const cases = [['shrimp-race', (s) => s.view.sprites.length === 1 && /Waiting|ready/.test(s.view.hud.status)], ['pixel-board', (s) => s.view.dots.length > 100]];
            for (const [template, seen] of cases) {
                const { robot } = await t.robot(alex, { name: template, profile_id: 'stream.stage' });
                const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template } } });
                assert.strictEqual(made.status, 201, made.text);
                const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
                socks.push(ws);
                ws.send({ type: 'join', robot_id: robot.id });
                const st = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
                assert.strictEqual(st.game.picker, template === 'pixel-board' ? 'swatch' : 'sprite');
                ws.send({ type: 'stage_input', id: 'j', input: { type: 'join', style: st.game.styles[1].key } });
                assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
                ws.send({ type: 'stage_input', id: 't', input: { type: 'tap', x: 0.5, y: 0.5 } });
                await ws.waitFor((m) => m.type === 'stage_view' && seen(m), 6000);
                const meta = (await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex })).json.game_meta;
                assert.ok(meta.options.length >= 5 && Object.keys(meta.events).length >= 2, JSON.stringify(meta).slice(0, 200));
            }
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
