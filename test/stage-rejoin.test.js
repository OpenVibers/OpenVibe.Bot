'use strict';
// Maticus, 12-04: "after switching tabs, my shrimp stops answering taps until a full reload". A viewer's socket closes
// (another tab, a phone asleep), Bot tells the game they left (Shrimp Quest keeps the shrimp, faded), and the page
// comes back still showing their shrimp. Their next tap must put them back in, on the same shrimp, never "Join first.".
// A viewer the owner removed, or one who never played, still has to join.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { cleanView, cleanControls, cleanElement } = require('../server/stage/catalog');
const { metaOf } = require('../server/stage/games');

(async () => {
    await check('a sprite can keep its player and drop the ring under it', () => {
        const v = cleanView({ sprites: [{ id: 'sq-1', player: 'usr_1', ring: false, x: 0.5, y: 0.5 }, { id: 'usr_2', player: 'usr_2', ring: 'no', x: 0.5, y: 0.5 }] });
        assert.deepStrictEqual(v.sprites.map((s) => [s.player, s.ring]), [['usr_1', false], ['usr_2', undefined]]);
        const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
        assert.match(view, /if \(mine && s\.ring !== false\)/);
        assert.match(view, /!playing && !leftHere && hasMine\(\)/, 'a character left behind after Leave does not count as playing');
        assert.match(view, /m\.error === 'Join first\.' && \['tap', 'aim', 'key', 'move', 'button'\].includes\(was\)\) \{ playing = false; leftHere = true; renderChrome\(\); openPicker\(\);/);
    });

    await check('where the buttons sit: top, bottom or a dragged point for the bar and the card, kept inside the video', () => {
        assert.deepStrictEqual(cleanControls({}), { bar: 'top' });
        assert.deepStrictEqual(cleanControls({ bar: 'bottom', you: 'left' }), { bar: 'bottom' });
        assert.deepStrictEqual(cleanControls({ bar: { x: 1.4, y: '0.8' }, you: { x: 0.1, y: -2 } }), { bar: { x: 1, y: 0.8 }, you: { x: 0.1, y: 0 } });
        const el = cleanElement({ kind: 'game', props: { template: 'shrimp-quest', controls: { bar: 'bottom' } } });
        assert.deepStrictEqual(el.props.controls, { bar: 'bottom' });
        assert.strictEqual(cleanElement({ kind: 'game', props: { template: 'shrimp-quest' } }).props.controls, undefined, 'unset: the game decides');
        assert.deepStrictEqual(metaOf({ controls: { bar: 'bottom' } }).controls, { bar: 'bottom' });
        const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
        assert.match(view, /layer\.classList\.toggle\('bar-bottom', c\.bar === 'bottom'\)/);
        assert.match(view, /if \(bar && c\.bar && typeof c\.bar === 'object'\) placeAt\(bar, c\.bar\);/);
        assert.match(view, /if \(controls\(\)\.you\) placeAt\(card, controls\(\)\.you\);/);
        const editor = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
        assert.match(editor, /\['top', 'Along the top'\], \['bottom', 'Along the bottom'\], \['own', 'Where I put them'\]/);
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const socks = [];
    const open = async (u, robot) => {
        const s = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(u)}` } });
        socks.push(s);
        s.send({ type: 'join', robot_id: robot.id });
        await s.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
        return s;
    };
    const ask = async (s, id, input) => { s.send({ type: 'stage_input', id, input }); return s.waitFor((m) => m.type === 'stage_result' && m.id === id); };
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);
        const owner = await open(alex, robot);   // the owner's page stays open, so the game keeps running

        await check('back after a dropped connection: the first tap puts them back on the same shrimp and it swims', async () => {
            let ws = await open(bob, robot);
            assert.strictEqual((await ask(ws, 'j1', { type: 'join', style: 'gold' })).ok, true);
            const first = await ws.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject));
            const me = first.view.sprites.find((s) => s.id === bob.subject);
            ws.close();
            const away = await owner.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && s.dim), 6000);
            assert.ok(away, 'the game kept the shrimp, faded');
            ws = await open(bob, robot);
            const st = ws.messages.find((m) => m.type === 'stage' && m.game);
            assert.strictEqual(st.game.playing, false, 'Bot has them as left');
            const tap = await ask(ws, 't1', { type: 'tap', x: me.x > 0.5 ? 0.2 : 0.8, y: 0.5 });
            assert.strictEqual(tap.ok, true, JSON.stringify(tap));
            const back = await ws.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && !s.dim && s.anim === 'swim'), 6000);
            const now = back.view.sprites.find((s) => s.id === bob.subject);
            assert.deepStrictEqual([now.style, back.view.sprites.filter((s) => s.id === bob.subject).length], ['gold', 1], 'the same shrimp, not a second one');
        });

        await check('someone who never played, or whom the owner removed, still joins first', async () => {
            const ws = await open(cara, robot);
            const never = await ask(ws, 'c1', { type: 'tap', x: 0.5, y: 0.5 });
            assert.deepStrictEqual([never.ok, never.error], [false, 'Join first.']);
            owner.send({ type: 'stage_owner', id: 'r1', action: 'remove', args: { player: bob.subject } });
            assert.strictEqual((await owner.waitFor((m) => m.type === 'stage_result' && m.id === 'r1')).ok, true);
            await owner.waitFor((m) => m.type === 'stage_view' && !m.view.sprites.some((s) => s.id === bob.subject), 6000);
            const bobWs = socks[socks.length - 2];
            const removed = await ask(bobWs, 't2', { type: 'tap', x: 0.5, y: 0.5 });
            assert.deepStrictEqual([removed.ok, removed.error], [false, 'Join first.']);
        });
        await check('the owner moves the buttons to the bottom and every viewer\'s frame says so', async () => {
            const st = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex });
            const game = st.json.elements.find((e) => e.kind === 'game');
            const before = owner.messages.filter((m) => m.type === 'stage' && m.game).pop();
            assert.deepStrictEqual(before.game.controls, { bar: 'top' });
            const saved = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${game.id}`, { user: alex, body: { props: { ...game.props, controls: { bar: { x: 0.5, y: 0.9 }, you: { x: 0.1, y: 0.5 } } } } });
            assert.strictEqual(saved.status, 200, saved.text);
            const after = await owner.waitFor((m) => m.type === 'stage' && m.game && typeof m.game.controls.bar === 'object', 6000);
            assert.deepStrictEqual(after.game.controls, { bar: { x: 0.5, y: 0.9 }, you: { x: 0.1, y: 0.5 } });
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
