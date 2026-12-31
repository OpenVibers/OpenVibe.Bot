'use strict';
/**
 * A game's own buttons on every player's controls (12-10, Maticus building Shrimp Quest: "a per-player button or toggle
 * on each player's own controls … shield on/off, shoot"). meta.input.buttons names up to six, each a hold or a toggle;
 * Bot passes a press of a declared button to the game (a toggle with the state the player asked for), refuses any
 * other, and paces them like keys; the game's per-player line says which toggles are on (players[id].on), sent to that
 * player alone; the viewer draws them on the pad, a phone's and a computer's (1 to 6 on a keyboard), lit while on.
 *
 *   node test/stage-player-buttons.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { cleanInput, cleanView, MAX_BUTTONS } = require('../server/stage/catalog');
const { boot, check, done } = require('./helpers/app');

const GAME = `module.exports = {
  meta: { name: 'Buttons', input: { tap: false, keys: [], buttons: [{ key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot' }] } },
  init(world) { world.p = {}; },
  join(world, player) { world.p[player.id] = { shield: false, shots: 0, held: false }; },
  leave(world, player) { delete world.p[player.id]; },
  input(world, player, input) {
    const p = world.p[player.id]; if (!p || input.type !== 'button') return;
    if (input.key === 'shield') p.shield = input.on === true;
    if (input.key === 'shoot') { p.held = input.down; if (input.down) p.shots += 1; }
  },
  view(world) {
    const ids = Object.keys(world.p);
    return {
      sprites: ids.map((id) => ({ id, player: id, x: 0.5, y: 0.5, glow: world.p[id].shield ? '#66ccff' : undefined, glowMode: 'steady' })),
      players: Object.fromEntries(ids.map((id) => [id, { hud: { shots: world.p[id].shots, held: world.p[id].held ? 1 : 0 }, on: world.p[id].shield ? ['shield'] : [] }])),
    };
  },
};`;

(async () => {
    await check('cleaning: six buttons at most, short keys that are no key\'s name, a label, a toggle', async () => {
        const i = cleanInput({ buttons: [
            { key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot now please please' }, { key: 'a', label: 'A again' },
            { key: 'Bad Key' }, { key: 'shield', label: 'twice' }, { key: 'dash' }, { key: 'b2' }, { key: 'c3' }, { key: 'd4' }, { key: 'e5' },
        ] });
        assert.strictEqual(MAX_BUTTONS, 6);
        assert.deepStrictEqual(i.buttons, [
            { key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot now plea' }, { key: 'dash', label: 'dash' },
            { key: 'b2', label: 'b2' }, { key: 'c3', label: 'c3' }, { key: 'd4', label: 'd4' },
        ]);
        assert.ok(!('buttons' in cleanInput({ keys: true })), 'no buttons, no field');
        const v = cleanView({ sprites: [], players: { usr_a: { hud: {}, on: ['shield', 'shield', 'Bad', 7, 'shoot'] }, usr_b: { hud: {} } } });
        assert.deepStrictEqual(v.players.usr_a.on, ['shield', 'shoot'], 'which toggles are on, once each');
        assert.ok(!('on' in v.players.usr_b), 'left out when the game says nothing');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME } });
        assert.strictEqual(made.status, 201, made.text);
        await t.call('POST', `/robots/${robot.id}/operators`, { user: alex, form: { username: '@bob', role: 'viewer' } }).catch(() => null);
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('a socket: the buttons reach the viewer, a press reaches the game, and the toggle comes back lit', async () => {
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const st = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            assert.deepStrictEqual(st.game.input.buttons, [{ key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot' }]);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);

            ws.send({ type: 'stage_input', id: 's1', input: { type: 'button', key: 'shield', down: true, on: true } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 's1')).ok, true);
            const lit = await ws.waitFor((m) => m.type === 'stage_view' && m.you && Array.isArray(m.you.on) && m.you.on.includes('shield'), 6000);
            assert.ok(lit.view.sprites.some((s) => s.player === bob.subject && s.glow === '#66ccff' && s.glowMode === 'steady'), 'the game shows the shield');

            ws.send({ type: 'stage_input', id: 'f1', input: { type: 'button', key: 'shoot', down: true } });
            await ws.waitFor((m) => m.type === 'stage_view' && m.you && m.you.hud && m.you.hud.shots === 1 && m.you.hud.held === 1, 6000);
            ws.send({ type: 'stage_input', id: 'f2', input: { type: 'button', key: 'shoot', down: false } });
            await ws.waitFor((m) => m.type === 'stage_view' && m.you && m.you.hud && m.you.hud.held === 0, 6000);

            ws.send({ type: 'stage_input', id: 's2', input: { type: 'button', key: 'shield', down: true, on: false } });
            await ws.waitFor((m) => m.type === 'stage_view' && m.you && Array.isArray(m.you.on) && !m.you.on.includes('shield'), 6000);

            // A button the game never declared is refused quietly, as a key it does not take is: never played.
            ws.send({ type: 'stage_input', id: 'x', input: { type: 'button', key: 'nuke', down: true } });
            await new Promise((r) => setTimeout(r, 600));
            assert.ok(!ws.messages.some((m) => m.type === 'stage_result' && m.id === 'x' && m.ok), 'never accepted');
        });

        await check('a key or a button pressed again too soon is answered, so the pad can say so (12-31)', async () => {
            const { robot: slow } = await t.robot(alex, { name: 'Slow tank', profile_id: 'stream.stage' });
            // tap_ms 10000: a press waits 2 s (a fifth of it), so the second press is too soon without racing a clock.
            const m = await t.call('POST', `/api/v1/robots/${slow.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME, props: { settings: { tap_ms: 10000 } } } });
            assert.strictEqual(m.status, 201, m.text);
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: slow.id });
            await ws.waitFor((x) => x.type === 'stage' && x.game && x.game.running, 6000);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join' } });
            assert.strictEqual((await ws.waitFor((x) => x.type === 'stage_result' && x.id === 'j')).ok, true);
            ws.send({ type: 'stage_input', id: 'b1', input: { type: 'button', key: 'shoot', down: true } });
            assert.strictEqual((await ws.waitFor((x) => x.type === 'stage_result' && x.id === 'b1')).ok, true);
            ws.send({ type: 'stage_input', id: 'b2', input: { type: 'button', key: 'shoot', down: false } });
            ws.send({ type: 'stage_input', id: 'b3', input: { type: 'button', key: 'shoot', down: true } });
            const again = await ws.waitFor((x) => x.type === 'stage_result' && x.id === 'b3');
            assert.deepStrictEqual([again.ok, again.error], [false, 'Too fast: wait a moment.']);
        });

        await check('the viewer: the pad on every screen, 1 to 6 on a keyboard, a lit toggle', async () => {
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
            assert.match(js, /const keys = \(input\.keys \|\| \[\]\)\.filter\(\(k\) => !touch \|\| k === 'a' \|\| k === 'b' \|\| \(input\.tap === false && !input\.aim\)\);/, 'a phone keeps its picture; a computer draws every key (12-31)');
            assert.match(js, /if \(!\(frame && frame\.game && playing && \(keys\.length \|\| buttons\.length\)\)\)/, 'buttons on a computer too');
            assert.match(js, /const digit = \/\^Digit\(\[1-6\]\)\$\/\.exec\(e\.code \|\| ''\);/, '1 to 6');
            assert.match(js, /function btnOn\(key\) \{ return you && Array\.isArray\(you\.on\) \? you\.on\.includes\(key\) : !!btnLocal\.get\(key\); \}/, 'the game\'s word first');
            assert.match(js, /ask\('stage_input', \{ input: \{ type: 'button', key: bt\.key, down: true, on \} \}, 'button'\);/);
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
            assert.match(css, /\.stage-pad-key\.is-toggle\.is-on \{/);
            const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8');
            assert.match(doc, /\| `button` \|/, 'the docs name the input');
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
