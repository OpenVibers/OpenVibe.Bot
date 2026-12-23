'use strict';
// Shrimp Quest's rules (server/stage/templates/shrimp-quest.js), run directly with the owner's options: the owner,
// 12-03, "way more customizable … finish everything"; Maticus's v1 (spawn, tap to swim, food, growth) and his later
// asks (upgrades, a tank that feeds itself, his own characters).
const assert = require('assert');
const { check, done } = require('./helpers/app');
const game = require('../server/stage/templates/shrimp-quest');
const { cleanOptionSchema, resolveOptions, stylesFromOptions, cleanView } = require('../server/stage/catalog');

const schema = cleanOptionSchema(game.meta.options);
let seed = 1;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const ctxWith = (values) => ({ random, settings: { max_players: 40 }, options: resolveOptions(schema, values) });
const run = (w, ctx, seconds) => { for (let i = 0; i < seconds * 10; i++) game.tick(w, 0.1, ctx); };

(async () => {
    await check('the options say what an owner can change, and every one has a default', () => {
        const keys = schema.map((f) => f.key);
        for (const k of ['characters', 'speed', 'grow', 'max_size', 'pellets', 'sink', 'food_life_s', 'auto_feed_min', 'upgrades', 'names']) assert.ok(keys.includes(k), k);
        const ch = schema.find((f) => f.key === 'characters');
        assert.ok(ch.styles, 'the characters are the styles');
        assert.deepStrictEqual(stylesFromOptions(schema, resolveOptions(schema, {})).map((s) => s.key), ['red', 'blue', 'gold']);
    });

    await check('his own characters: their names on the picker, their colours on the shrimp', () => {
        const ctx = ctxWith({ characters: [{ key: 'cherry', label: 'Cherry', color: '#ff2244' }, { key: 'blue-dream', label: 'Blue dream', color: '#3355ff' }] });
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, { style: 'blue-dream' }, null, ctx);
        game.join(w, { id: 'usr_b', name: 'Bob' }, { style: 'red' }, null, ctx);
        const v = cleanView(game.view(w, ctx));
        assert.deepStrictEqual(v.sprites.map((s) => [s.style, s.tint]), [['blue-dream', '#3355ff'], ['cherry', '#ff2244']], 'an unknown pick gets the first');
    });

    await check('the tank feeds itself on its timer, the pellets it was told', () => {
        const ctx = ctxWith({ auto_feed_min: 1, auto_feed_pellets: 5, sink: 0.3 });
        const w = {}; game.init(w);
        run(w, ctx, 59);
        assert.strictEqual(w.food.length, 0);
        run(w, ctx, 2);
        assert.strictEqual(w.food.length, 5);
        run(w, ctx, 60);
        assert.ok(w.food.length >= 5, 'and again a minute later');
    });

    await check('eating grows by the owner\'s amount, up to the biggest size; pellets buy upgrades; progress is kept', () => {
        const ctx = ctxWith({ grow: 0.5, max_size: 3, upgrade_cost: 1 });
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        const s = w.shrimp.usr_a;
        game.owner(w, 'food', { x: s.x, y: s.y, count: 12 }, ctx);
        run(w, ctx, 3);
        assert.strictEqual(s.size, 3, 'capped at the biggest size');
        assert.strictEqual(s.eaten, 12);
        const view = cleanView(game.view(w, ctx));
        const mine = view.players.usr_a;
        assert.deepStrictEqual([mine.hud.pellets, mine.hud.size], [12, 3]);
        assert.deepStrictEqual(mine.actions.map((a) => [a.args.kind, a.enabled]), [['speed', true], ['nose', true], ['glow', false]], 'a glow costs 15');
        assert.strictEqual(game.input(w, { id: 'usr_a' }, { type: 'upgrade', args: { kind: 'speed' } }, ctx), undefined);
        assert.match(game.input(w, { id: 'usr_a' }, { type: 'upgrade', args: { kind: 'glow' } }, ctx), /need 15 pellets/);
        assert.deepStrictEqual(game.saves(w).usr_a, { size: 3, eaten: 12, spent: 5, up: { speed: 1 } });
        // Back the next day: the save comes back with them.
        const w2 = {}; game.init(w2);
        game.join(w2, { id: 'usr_a', name: 'Ann' }, {}, game.saves(w).usr_a, ctx);
        assert.deepStrictEqual([w2.shrimp.usr_a.size, w2.shrimp.usr_a.up.speed, game.saves(w2).usr_a.spent], [3, 1, 5]);
        assert.deepStrictEqual(view.boards.biggest.map((r) => [r.name, r.value]), [['Ann', 3]]);
    });

    await check('upgrades off: no moves offered and none taken; names off: no labels', () => {
        const ctx = ctxWith({ upgrades: false, names: false });
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        const v = cleanView(game.view(w, ctx));
        assert.deepStrictEqual([v.players.usr_a.actions, v.sprites[0].label], [[], '']);
        assert.match(game.input(w, { id: 'usr_a' }, { type: 'upgrade', args: { kind: 'speed' } }, ctx), /off/);
    });

    await check('a guest\'s progress is never kept, nor on the record', () => {
        const ctx = ctxWith({});
        const w = {}; game.init(w);
        game.join(w, { id: 'guest:g1', name: 'Guest 1', guest: true }, {}, null, ctx);
        const s = w.shrimp['guest:g1'];
        game.owner(w, 'food', { x: s.x, y: s.y, count: 3 }, ctx);
        run(w, ctx, 3);
        assert.ok(s.eaten > 0);
        assert.deepStrictEqual([game.saves(w), Object.keys(w.best)], [{}, []]);
    });
    await check('Maticus\'s settle: it swims, slows at its point, sinks a little, settles, then hovers; the tank reaches the edges', () => {
        const ctx = ctxWith({ speed: 0.3 });
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        const s = w.shrimp.usr_a;
        s.x = 0.2; s.y = 0.5;
        game.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.7, y: 0.5 }, ctx);
        run(w, ctx, 0.8);
        let v = cleanView(game.view(w, ctx)).sprites[0];
        assert.deepStrictEqual([v.anim, v.pace > 0.35], ['swim', true]);
        run(w, ctx, 4);
        assert.ok(Math.abs(s.x - 0.7) < 0.01, `at its point: ${s.x}`);
        assert.ok(s.ty > 0.5 && s.ty <= 0.5 + 0.015, 'and sinks a little under it');
        v = cleanView(game.view(w, ctx)).sprites[0];
        assert.ok(['settle', 'idle'].includes(v.anim) && v.pace < 0.35, JSON.stringify(v));
        run(w, ctx, 3);
        assert.strictEqual(cleanView(game.view(w, ctx)).sprites[0].anim, 'idle', 'then it hovers');
        game.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.5, y: 1 }, ctx);
        run(w, ctx, 5);
        assert.ok(s.y > 0.95, `to the bottom edge, no invisible wall: ${s.y}`);
    });

    await check('an arrow (or !left in chat) swims a step from where it was headed; a release does nothing; the tank holds it', () => {
        const ctx = ctxWith({});
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        const s = w.shrimp.usr_a;
        s.tx = 0.5; s.ty = 0.5;
        assert.deepStrictEqual(game.meta.input.keys, ['up', 'down', 'left', 'right']);
        game.input(w, { id: 'usr_a' }, { type: 'key', key: 'left', down: true }, ctx);
        game.input(w, { id: 'usr_a' }, { type: 'key', key: 'left', down: false }, ctx);
        game.input(w, { id: 'usr_a' }, { type: 'key', key: 'up', down: true }, ctx);
        assert.deepStrictEqual([Math.round(s.tx * 100), Math.round(s.ty * 100), s.flip], [38, 38, true]);
        for (let i = 0; i < 10; i++) game.input(w, { id: 'usr_a' }, { type: 'key', key: 'right', down: true }, ctx);
        assert.strictEqual(s.tx, 0.98, 'the right edge holds it');
    });

    await check('a character drawn in a look (no art needed): its look, accent and markings are kept; anything else is dropped', () => {
        const { cleanElement } = require('../server/stage/catalog');
        const c = cleanElement({ kind: 'game', props: { template: 'shrimp-quest', styles: {
            glass: { look: 'glass', color: '#ff6a3d', accent: '#ffb347', pattern: 'band' },
            bot: { look: 'robot', accent: '#ffd400', pattern: 'stripes', still: 'still' },
            odd: { look: 'velvet', accent: 'gold', pattern: 'plaid' },
        } } });
        const st = c.props.styles;
        assert.deepStrictEqual([st.glass.look, st.glass.accent, st.glass.pattern, st.glass.asset], ['glass', '#ffb347', 'band', null]);
        assert.deepStrictEqual([st.bot.look, st.bot.pattern, st.bot.still], ['robot', 'stripes', 'still']);
        assert.deepStrictEqual([st.odd.look, st.odd.accent, st.odd.pattern], [undefined, undefined, undefined]);
    });

    await check('a shrimp whose viewer left is drawn faded with just its name (no "(away)" on the picture)', () => {
        const ctx = ctxWith({});
        const w = {}; game.init(w);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        game.leave(w, { id: 'usr_a' });
        const s = cleanView(game.view(w, ctx)).sprites[0];
        assert.deepStrictEqual([s.label, s.dim], ['Ann', true]);
        game.join(w, { id: 'usr_a', name: 'Ann' }, {}, null, ctx);
        assert.strictEqual(cleanView(game.view(w, ctx)).sprites[0].dim, undefined, 'back: as bright as anyone');
    });
    done();
})();
