'use strict';
// A game's options and each player's own line (the owner, 12-03: "way more customizable … finish everything"): the
// Stage page reads the game's option schema; the owner changes them and the running game takes them at once without
// starting the world again; each viewer gets their own numbers and moves, and nobody else's.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const socks = [];
    const open = async (user) => { const s = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(user)}` } }); socks.push(s); return s; };
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;
        const made = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', name: 'Shrimp Quest', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);
        const game = made.json.element;

        await check('the stage says what the game\'s options are (its schema), for the Stage page and agents', async () => {
            const r = await t.call('GET', base, { user: alex });
            const meta = r.json.game_meta;
            assert.ok(meta && Array.isArray(meta.options), JSON.stringify(r.json).slice(0, 300));
            const ch = meta.options.find((f) => f.key === 'characters');
            assert.deepStrictEqual([ch.type, ch.styles, ch.default.map((x) => x.key)], ['list', true, ['red', 'blue', 'gold']]);
            assert.ok(meta.options.some((f) => f.key === 'auto_feed_min' && f.type === 'integer' && f.unit === 'min'));
            assert.strictEqual(meta.actions, 'Upgrades');
        });

        let owner; let bobWs; let caraWs;
        await check('each player gets their own numbers and moves; nobody else\'s', async () => {
            owner = await open(alex); owner.send({ type: 'join', robot_id: robot.id });
            await owner.waitFor((m) => m.type === 'stage' && m.game);
            bobWs = await open(bob); bobWs.send({ type: 'join', robot_id: robot.id });
            await bobWs.waitFor((m) => m.type === 'stage' && m.game);
            caraWs = await open(cara); caraWs.send({ type: 'join', robot_id: robot.id });
            await caraWs.waitFor((m) => m.type === 'stage' && m.game);
            bobWs.send({ type: 'stage_input', id: 'j', input: { type: 'join', style: 'gold' } });
            assert.strictEqual((await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            const mine = await bobWs.waitFor((m) => m.type === 'stage_view' && m.you && m.you.hud && m.you.hud.size === 1);
            assert.deepStrictEqual(mine.you.actions.map((a) => a.args.kind), ['speed', 'nose', 'glow']);
            assert.strictEqual(mine.view.players, undefined, 'the whole table is never sent');
            const seen = await caraWs.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject));
            assert.strictEqual(seen.you, undefined, 'cara is not playing: no line for her, never bob\'s');
            bobWs.send({ type: 'stage_input', id: 'u', input: { type: 'upgrade', args: { kind: 'glow' } } });
            const refused = await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'u');
            assert.deepStrictEqual([refused.ok, /need 15 pellets/.test(refused.error)], [false, true], JSON.stringify(refused));
        });

        await check('the owner\'s own characters and rules reach the running game at once, the tank as it was', async () => {
            const n = owner.messages.length;
            const patched = await t.call('PATCH', `${base}/elements/${game.id}`, { user: alex, body: { props: { template: 'shrimp-quest',
                options: { characters: [{ key: 'cherry', label: 'Cherry', color: '#ff2244' }, { key: 'gold', label: 'Golden', color: '#ffcc00' }], names: false } } } });
            assert.strictEqual(patched.status, 200, patched.text);
            const st = await owner.waitFor((m) => owner.messages.indexOf(m) >= n && m.type === 'stage' && m.game && m.game.styles[0] && m.game.styles[0].key === 'cherry');
            assert.deepStrictEqual(st.game.styles.map((s) => [s.key, s.label]), [['cherry', 'Cherry'], ['gold', 'Golden']]);
            const after = await owner.waitFor((m) => owner.messages.indexOf(m) >= n && m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && s.label === '' && s.tint === '#ffcc00'));
            assert.ok(after, 'bob\'s gold shrimp is still in the tank, now Golden-coloured and unnamed');
        });

        await check('an option out of range is held to the game\'s own limits', async () => {
            await t.call('PATCH', `${base}/elements/${game.id}`, { user: alex, body: { props: { template: 'shrimp-quest', options: { speed: 99, characters: [{ key: 'cherry', label: 'Cherry' }] } } } });
            const g = t.app.locals.stageGames._games.get(robot.id);
            for (let i = 0; i < 50 && !(g && g.options && g.options.speed === 0.6); i++) await t.wait(50);
            assert.strictEqual(g.options.speed, 0.6, 'the game says 0.6 at most');
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
