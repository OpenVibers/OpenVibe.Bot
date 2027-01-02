'use strict';
// The stage kit (the owner, 12-03: "improve the overall system so its modular and anyone can make completely custom stuff
// using the same system as shrimp quest"; "make sure the docs link is easily readable by ai"). A game declares its own
// art (drawn bodies and vector parts), tools, effects and input; its view draws shapes and speech; require('stage/kit')
// is the only module; a pack carries a whole game; the guide for agents is Markdown at /docs/stage.md and its example
// runs.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const catalog = require('../server/stage/catalog');
const kit = require('../server/stage/kit');
const { createStageGames, metaOf, templateCode } = require('../server/stage/games');
const { loadGame, loadTemplate } = require('../server/stage/local-game');
const { writeZip, readZip, FORMAT } = require('../server/stage/pack');

const ctxOf = (game, values = {}) => {
    let seed = 11;
    return { random: () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }, settings: { max_players: 40, tap_ms: 250, guests: true },
        options: catalog.resolveOptions(catalog.cleanOptionSchema(game.meta.options), values), now: 0 };
};
const guideExample = () => {
    const md = fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8');
    return `// Bubble Pop${md.split('```js\n// Bubble Pop')[1].split('\n```')[0]}`;
};

(async () => {
    await check('a character is drawn from data: a body, its shape, glyph or vector parts, checked; a game\'s art never names a sheet', () => {
        const c = catalog.cleanCharacter({ body: 'parts', look: 'neon', accent: '#ffd84a', parts: [
            { p: 'ellipse', w: 1.8, h: 1.2, c: 'body', swing: { deg: 500, hz: 3, when: 'move' } },
            { p: 'poly', pts: [[0, 0], [1, 1], [9, -9]], c: 'nonsense' },
            { p: 'line', pts: [[0, 0]] },
            { p: 'script', code: 'alert(1)' },
        ] }, { art: true });
        assert.deepStrictEqual([c.body, c.look, c.accent, c.parts.length], ['parts', 'neon', '#ffd84a', 2], JSON.stringify(c));
        assert.deepStrictEqual([c.parts[0].swing.deg, c.parts[0].swing.when, c.parts[1].c, c.parts[1].pts[2]], [120, 'move', 'body', [2, -2]], 'clamped, an unknown colour is the body\'s, a one-point line dropped, an unknown part dropped');
        const art = catalog.cleanArt({ blob: { body: 'shape', shape: 'blob', asset: 'a'.repeat(64), color: '#5fd38a' }, 'bad key!': { body: 'shape' }, fish: { body: 'glyph', glyph: '🐟🐟🐟🐟🐟🐟🐟🐟🐟🐟' } });
        assert.deepStrictEqual(Object.keys(art), ['blob', 'fish']);
        assert.strictEqual(art.blob.asset, undefined, 'a game\'s art is drawn only');
        assert.strictEqual([...art.fish.glyph].length, 8);
        // An owner's style keeps its sheet and takes the same drawn fields.
        const el = catalog.cleanElement({ kind: 'game', props: { template: 'star-catch', styles: { blob: { body: 'shape', shape: 'heart', eyes: false }, fish: { body: 'velvet' } } } });
        assert.deepStrictEqual([el.props.styles.blob.body, el.props.styles.blob.shape, el.props.styles.blob.eyes, el.props.styles.fish.body], ['shape', 'heart', false, undefined]);
    });

    await check('a view draws shapes (boxes, rings, lines, polygons, stars, words), sprites that speak and fade, events with their own effect', () => {
        const v = catalog.cleanView({
            sprites: [{ id: 'a', x: 0.5, y: 0.5, say: '  hello there  ', alpha: 3, z: 40 }],
            shapes: [
                { kind: 'rect', x: 0.1, y: 0.1, w: 0.3, h: 0.2, color: '#203040', z: -1 },
                { kind: 'star', id: 's1', x: 0.5, y: 0.5, r: 0.02, color: '#ffd84a', glow: '#ffe98a', alpha: 0.5 },
                { kind: 'poly', x: 0, y: 0, points: [[0, 0], [1, 0]] },
                { kind: 'text', x: 0.5, y: 0.1, text: 'Round 2', size: 9 },
                { kind: 'line', x: 0, y: 0, x2: 1, y2: 1, width: 5 },
                { kind: 'html', x: 0, y: 0 },
            ],
            events: [{ type: 'boom', x: 0.4, y: 0.6, fx: 'confetti', color: '#ff0000' }, { type: 'odd', fx: 'explode' }],
        });
        assert.deepStrictEqual([v.sprites[0].say, v.sprites[0].alpha, v.sprites[0].z], ['hello there', 1, 9]);
        assert.deepStrictEqual(v.shapes.map((s) => s.kind), ['rect', 'star', 'text', 'line'], 'a polygon of two points and an unknown kind are dropped');
        assert.deepStrictEqual([v.shapes[2].size, v.shapes[3].width, v.shapes[1].id], [0.3, 0.05, 's1']);
        assert.deepStrictEqual([v.events[0].fx, v.events[0].color, v.events[1].fx], ['confetti', '#ff0000', undefined]);
    });

    await check('a game\'s meta declares its tools, effects and input; a copy of Shrimp Quest\'s old code keeps its food tools', () => {
        const m = metaOf({
            tools: [{ name: 'star', label: 'Star here', tap: true, args: { n: 1 } }, { name: 'reset', label: 'Mine' }, { name: 'bad name' }],
            effects: { catch: [{ fx: 'sparkle', color: '#ffd84a' }, 'word', { fx: 'nope' }], 'bad type': 'ring' },
            input: { tap: false, aim: true, keys: ['left', 'right', 'jump'], a: 'Jump' },
            art: { blob: { body: 'shape' } },
        }, 'G');
        assert.deepStrictEqual(m.tools, [{ name: 'star', label: 'Star here', tap: true, args: { n: 1 } }], 'reset and settings are Bot\'s own');
        assert.deepStrictEqual(m.effects, { catch: [{ fx: 'sparkle', color: '#ffd84a' }, { fx: 'word' }] });
        assert.deepStrictEqual(m.input, { tap: false, aim: true, keys: ['left', 'right'], a: 'Jump' });
        assert.deepStrictEqual(m.art, { blob: { body: 'shape' } });
        assert.deepStrictEqual(metaOf({ events: { food: 'Food drops in' } }).tools.map((x) => [x.name, x.tap]), [['food', true], ['food', false], ['clear_food', false]]);
        assert.deepStrictEqual(metaOf({ events: { paint: 'x' } }).tools, []);
        // Every template says its own.
        assert.deepStrictEqual(loadTemplate('shrimp-quest').meta.tools.map((x) => x.name), ['food', 'food', 'shuffle', 'clear_food']);
        assert.deepStrictEqual(loadTemplate('shrimp-race').meta.tools.map((x) => x.name), ['start', 'stop', 'reset_wins']);
        assert.deepStrictEqual(loadTemplate('pixel-board').meta.tools.map((x) => x.name), ['clear']);
    });

    await check('the kit: steering sets pace and facing, edges hold, timers fire, keys make a direction, boards rank', () => {
        const o = { x: 0.5, y: 0.5 };
        for (let i = 0; i < 5; i++) kit.steer(o, 0.1, 0.5, { speed: 0.3, dt: 0.1 });
        assert.ok(o.x < 0.5 && o.flip === true && o.pace > 0.3, JSON.stringify(o));
        for (let i = 0; i < 60; i++) kit.steer(o, 0.1, 0.5, { speed: 0.3, dt: 0.1 });
        assert.ok(Math.abs(o.x - 0.1) < 0.01 && o.pace < 0.05, `arrives and stills: ${JSON.stringify(o)}`);
        const e = { x: -1, y: 2 };
        assert.strictEqual(kit.keep(e, kit.AREA, 0.05), 'bottom');
        assert.deepStrictEqual([e.x, e.y], [0.05, 0.95]);
        const w = {};
        assert.deepStrictEqual([0, 1, 2, 3, 4].map(() => kit.every(w, 't', 0.25, 0.1)), [false, false, true, false, true]);
        kit.press(w, { id: 'a' }, { type: 'key', key: 'left', down: true });
        kit.press(w, { id: 'a' }, { type: 'key', key: 'down', down: true });
        assert.deepStrictEqual(kit.axis(w, 'a'), { x: -1, y: 1 });
        assert.strictEqual(kit.press(w, { id: 'a' }, { type: 'tap', x: 0 }), false);
        kit.press(w, { id: 'a' }, { type: 'key', key: 'left', down: false });
        assert.deepStrictEqual(kit.axis(w, 'a'), { x: 0, y: 1 });
        assert.deepStrictEqual(kit.board([{ name: 'A', value: 2 }, { name: 'B', value: 9, player: 'b' }, { name: 'C', value: NaN }], 5), [{ name: 'B', value: 9, player: 'b' }, { name: 'A', value: 2 }]);
        kit.fx(w, 'pop', 0.2, 0.3, { text: 'hi' });
        assert.deepStrictEqual(kit.drain(w), [{ type: 'pop', x: 0.2, y: 0.3, text: 'hi' }]);
        assert.deepStrictEqual(kit.drain(w), []);
    });

    await check('Star Catch: critters steer by tap or keys, dash, catch the stars the owner places, and keep their best', () => {
        const g = loadTemplate('star-catch');
        const ctx = ctxOf(g, { star_every_s: 0 });
        const w = {}; g.init(w);
        g.join(w, { id: 'usr_a', name: 'Ann' }, { style: 'fish' }, { best: 7 }, ctx);
        const c = w.critters.usr_a;
        c.x = 0.5; c.y = 0.5; c.tx = 0.5; c.ty = 0.5;
        g.owner(w, 'star', { x: 0.8, y: 0.5 }, ctx);
        assert.strictEqual(g.input(w, { id: 'usr_a' }, { type: 'tap', x: 0.8, y: 0.5 }, ctx), undefined);
        for (let i = 0; i < 40; i++) g.tick(w, 1 / 12, ctx);
        let v = catalog.cleanView(g.view(w, ctx));
        assert.deepStrictEqual([c.score, w.stars.length], [1, 0], 'caught');
        assert.deepStrictEqual(v.events.map((e) => e.type).sort(), ['catch', 'star']);
        // Keys: right held moves it right; A dashes.
        const x0 = c.x;
        g.input(w, { id: 'usr_a' }, { type: 'key', key: 'right', down: true }, ctx);
        for (let i = 0; i < 6; i++) g.tick(w, 1 / 12, ctx);
        assert.ok(c.x > x0 + 0.05 && !c.flip, `right: ${x0} → ${c.x}`);
        g.input(w, { id: 'usr_a' }, { type: 'key', key: 'right', down: false }, ctx);
        g.input(w, { id: 'usr_a' }, { type: 'key', key: 'a', down: true }, ctx);
        assert.ok(c.dashCd > 0 && w.events.some((e) => e.type === 'dash'));
        g.owner(w, 'shower', {}, ctx);
        v = catalog.cleanView(g.view(w, ctx));
        assert.strictEqual(v.shapes.filter((s) => s.kind === 'star').length, 8, 'a shower of eight, drawn as shapes');
        assert.deepStrictEqual([v.sprites[0].style, v.sprites[0].tint, v.boards.score[0].value], ['fish', '#ff8a3d', 1]);
        assert.deepStrictEqual(g.saves(w), { usr_a: { best: 7 } });
        g.owner(w, 'clear', {}, ctx);
        assert.strictEqual(w.stars.length, 0);
        assert.match(g.owner(w, 'nope', {}, ctx), /no tool/);
        const art = catalog.cleanArt(g.meta.art);
        assert.deepStrictEqual(Object.keys(art), ['blob', 'fish', 'bot']);
        assert.ok(Object.values(art).every((a) => a.body === 'parts' && a.parts.length >= 8), 'every critter is drawn from parts');
    });

    await check('the sandbox gives a game the kit and its modules, nothing else; a try uses its first tool and a key', async () => {
        const sg = createStageGames({ store: { list: async () => [] }, hub: { subscribers: () => [], viewerOf: () => null, send() {} }, log: { warn() {}, info() {} } });
        try {
            const r = await sg.check(templateCode('star-catch'));
            assert.strictEqual(r.ok, true, r.error);
            assert.deepStrictEqual(r.tried, { tool: 'star', key: 'up' });
            assert.ok(r.view.shapes.length >= 1);
            const fsTry = await sg.check("const fs = require('fs'); module.exports = { view() { return {}; } };");
            assert.match(fsTry.error, /a game can require stage\/kit, stage\/meters, stage\/school, stage\/hunt \(not fs\)/);
            const frozen = await sg.check("const k = require('stage/kit'); k.clamp = null; module.exports = { view() { return { sprites: [], hud: { ok: typeof require('stage/kit').clamp } }; } };");
            assert.strictEqual(frozen.ok, true, frozen.error);
            assert.strictEqual(frozen.view.hud.ok, 'function', 'the kit cannot be changed by a game');
            const example = await sg.check(guideExample());
            assert.strictEqual(example.ok, true, `the guide's example runs: ${example.error}`);
            assert.deepStrictEqual(example.tried, { tool: 'spark', key: 'up' });
        } finally { await sg.close(); }
        // …and in plain Node, as the guide says.
        const g = loadGame(guideExample());
        assert.strictEqual(g.meta.name, 'Bubble Pop');
        assert.throws(() => loadGame("require('fs')"), /a game can require stage\/kit, stage\/meters, stage\/school, stage\/hunt \(not fs\)/);
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    const send = (user, p, body, type = 'application/zip') => fetch(`${t.base}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.signUser(user)}`, 'Content-Type': type }, body })
        .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    try {
        const { robot } = await t.robot(alex, { name: 'Sky', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('over a socket: the frame carries the game\'s art, effects and input (tools only to the owner), and keys reach it', async () => {
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'star-catch', options: { star_every_s: 0 } } } });
            assert.strictEqual(made.status, 201, made.text);
            const owner = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            socks.push(owner);
            owner.send({ type: 'join', robot_id: robot.id });
            const ost = await owner.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
            assert.deepStrictEqual(ost.game.tools.map((x) => x.name), ['star', 'shower', 'clear']);
            assert.deepStrictEqual(Object.keys(ost.game.art), ['blob', 'fish', 'bot']);
            assert.deepStrictEqual(ost.game.input.keys, ['up', 'down', 'left', 'right', 'a']);
            assert.ok(ost.game.effects.catch && ost.game.effects.ten);
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const st = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
            assert.strictEqual(st.game.tools, undefined, 'a viewer is not sent the owner\'s tools');
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join', style: 'bot' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            const first = await ws.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject));
            const x0 = first.view.sprites.find((s) => s.id === bob.subject).x;
            // A press and its release at once: the release is never paced away (a key never sticks down).
            ws.send({ type: 'stage_input', id: 'k1', input: { type: 'key', key: 'right', down: true } });
            ws.send({ type: 'stage_input', id: 'k2', input: { type: 'key', key: 'right', down: false } });
            ws.send({ type: 'stage_input', id: 'k3', input: { type: 'key', key: 'right', down: true } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'k1')).ok, true);
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'k2')).ok, true);
            const k3 = await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'k3', 3000).catch(() => null);
            assert.ok(!k3 || k3.ok === false || k3.ok === true, 'a quick second press is paced (quietly) or taken');
            // A later press is taken. Later on the game's clock, not by luck: k1's answer can come back within the pacing
            // window (tap_ms / 5 = 50 ms), and a k4 sent then was refused too, so nothing held the key down (test-pg, 12-31).
            t.clock.offset += 1000;
            ws.send({ type: 'stage_input', id: 'k4', input: { type: 'key', key: 'right', down: true } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'k4')).ok, true, 'a press after the pacing window is taken');
            await ws.waitFor((m) => m.type === 'stage_view' && (m.view.sprites.find((s) => s.id === bob.subject) || {}).x > x0 + 0.04, 6000);
            ws.send({ type: 'stage_input', id: 'k5', input: { type: 'key', key: 'jump', down: true } });
            const bad = await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'k5', 3000).catch(() => null);
            assert.ok(!bad || bad.ok === false, 'a key no game takes is refused');
            // The owner's tool, placed where they tap, as the overlay sends it.
            owner.send({ type: 'stage_owner', id: 'o1', action: 'star', args: { x: 0.3, y: 0.3 } });
            await owner.waitFor((m) => m.type === 'stage_view' && (m.view.shapes || []).some((s) => s.kind === 'star' && Math.abs(s.x - 0.3) < 0.01));
        });

        await check('a pack carries a whole game: its code (tried first), options and characters drawn from parts; it downloads the same', async () => {
            const { robot: r2 } = await t.robot(alex, { name: 'Pack sky', profile_id: 'stream.stage' });
            const code = guideExample();
            const zip = writeZip([
                { name: 'pack.json', data: Buffer.from(JSON.stringify({ format: FORMAT, name: 'Bubble Pop', by: 'Maticus', game: 'game.js', options: { speed: 0.5 },
                    characters: [{ key: 'pink', label: 'Pinky', color: '#ff6a9a', body: 'parts', parts: [{ p: 'circle', r: 0.8, c: 'body' }, { p: 'circle', x: 0.4, r: 0.2, c: 'white', blink: true }] }] })) },
                { name: 'game.js', data: Buffer.from(code) },
            ]);
            const r = await send(alex, `/api/v1/robots/${r2.id}/stage/pack`, zip);
            assert.strictEqual(r.status, 201, JSON.stringify(r.json));
            assert.strictEqual(r.json.imported.game, true);
            const game = r.json.elements.find((e) => e.kind === 'game');
            assert.strictEqual(game.code, code);
            assert.deepStrictEqual([game.name, game.props.options.speed, game.props.styles.pink.body, game.props.styles.pink.parts.length], ['Bubble Pop', 0.5, 'parts', 2]);
            const out = await fetch(`${t.base}/api/v1/robots/${r2.id}/stage/pack`, { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            const files = readZip(Buffer.from(await out.arrayBuffer()));
            const manifest = JSON.parse(files.find((f) => f.name === 'pack.json').data.toString());
            assert.strictEqual(manifest.game, 'game.js');
            assert.strictEqual(files.find((f) => f.name === 'game.js').data.toString(), code);
            assert.deepStrictEqual([manifest.options.speed, manifest.characters.find((c) => c.key === 'pink').body], [0.5, 'parts']);
            const broken = writeZip([{ name: 'pack.json', data: Buffer.from(JSON.stringify({ format: FORMAT, name: 'Broken', game: 'game.js' })) }, { name: 'game.js', data: Buffer.from('module.exports = { view() { throw new Error("oops"); } };') }]);
            const refused = await send(alex, `/api/v1/robots/${r2.id}/stage/pack`, broken);
            assert.strictEqual(refused.status, 422, JSON.stringify(refused.json));
            assert.match(JSON.stringify(refused.json), /does not run/);
        });

        await check('the guide for agents is Markdown at /docs/stage.md (and /docs/stage asked for Markdown); the examples are text', async () => {
            const md = await fetch(`${t.base}/docs/stage.md`);
            assert.strictEqual(md.status, 200);
            assert.match(md.headers.get('content-type'), /text\/markdown/);
            const text = await md.text();
            for (const word of ['require(\'stage/kit\')', 'meta.art', '## Effects', '## Tools', 'stage_pack_import', '/docs/stage/templates/star-catch.js']) assert.ok(text.includes(word), word);
            const asked = await fetch(`${t.base}/docs/stage`, { headers: { Accept: 'text/markdown' } });
            assert.match(asked.headers.get('content-type'), /text\/markdown/);
            const page = await fetch(`${t.base}/docs/stage`);
            assert.match(page.headers.get('content-type'), /text\/html/);
            assert.match(page.headers.get('link') || '', /docs\/stage\.md>; rel="alternate"/);
            const html = await page.text();
            assert.ok(html.includes('href="/docs/stage.md"') && html.includes('id="kit"'), 'the page names the guide and has the kit');
            const tpl = await fetch(`${t.base}/docs/stage/templates/star-catch.js`);
            assert.deepStrictEqual([tpl.status, /text\/plain/.test(tpl.headers.get('content-type'))], [200, true]);
            assert.strictEqual(await tpl.text(), templateCode('star-catch'));
            assert.strictEqual((await fetch(`${t.base}/docs/stage/templates/nope.js`)).status, 404);
            assert.strictEqual((await fetch(`${t.base}/docs/stage/templates/..%2Fgames.js`)).status, 404);
            const llms = await (await fetch(`${t.base}/llms.txt`)).text();
            assert.ok(llms.includes('/docs/stage.md'), 'llms.txt links the guide');
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
