'use strict';
/**
 * A game's button resting after use (12-10, Maticus's shoot): players[id].cooldowns { key: seconds left } reaches that
 * player alone, cleaned (a button's key, 0.05 to 60 s), and the viewer draws it on the button as a sweep that empties.
 *
 *   node test/stage-button-cooldowns.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { cleanView } = require('../server/stage/catalog');
const { boot, check, done } = require('./helpers/app');

const GAME = `module.exports = {
  meta: { name: 'Cooldowns', input: { tap: false, keys: [], buttons: [{ key: 'shoot', label: 'Shoot' }] } },
  init(world) { world.p = {}; },
  join(world, player) { world.p[player.id] = { rest: 0, shots: 0 }; },
  leave(world, player) { delete world.p[player.id]; },
  input(world, player, input) {
    const p = world.p[player.id]; if (!p || input.type !== 'button' || !input.down) return;
    if (p.rest > 0) return 'Reloading';
    p.shots += 1; p.rest = 1;
  },
  tick(world, dt) { for (const p of Object.values(world.p)) p.rest = Math.max(0, p.rest - dt); },
  view(world) {
    const ids = Object.keys(world.p);
    return {
      sprites: ids.map((id) => ({ id, player: id, x: 0.5, y: 0.5 })),
      players: Object.fromEntries(ids.map((id) => [id, { hud: { shots: world.p[id].shots }, cooldowns: { shoot: world.p[id].rest } }])),
    };
  },
};`;

(async () => {
    await check('cleaning: a button\'s key, 0.05 to 60 seconds, the rest dropped', async () => {
        const v = cleanView({ sprites: [], players: { usr_a: { hud: {}, cooldowns: { shoot: 0.4, dash: 0.01, Bad: 3, jump: 'x', long: 500 } }, usr_b: { hud: {}, cooldowns: { shoot: 0 } } } });
        assert.deepStrictEqual(v.players.usr_a.cooldowns, { shoot: 0.4, long: 60 });
        assert.ok(!('cooldowns' in v.players.usr_b), 'nothing resting, no field');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME } });
        assert.strictEqual(made.status, 201, made.text);
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('a shot rests the button for that player, then it comes back', async () => {
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            ws.send({ type: 'stage_input', id: 'f', input: { type: 'button', key: 'shoot', down: true } });
            const resting = await ws.waitFor((m) => m.type === 'stage_view' && m.you && m.you.cooldowns && m.you.cooldowns.shoot > 0, 6000);
            assert.ok(resting.you.cooldowns.shoot <= 1 && resting.you.hud.shots === 1);
            await ws.waitFor((m) => m.type === 'stage_view' && m.you && !m.you.cooldowns && m.you.hud.shots === 1, 6000);
        });

        await check('the viewer draws it as a sweep on the button', async () => {
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
            assert.match(js, /b\.style\.setProperty\('--cd', String\(Math\.min\(1, left \/ of\)\)\);/);
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
            assert.match(css, /\.stage-pad-key\.is-cool::after \{[^}]*conic-gradient\(rgba\(10, 14, 24, 0\.55\) calc\(var\(--cd, 0\) \* 360deg\), transparent 0\)/);
            assert.match(fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8'), /players\[id\]\.cooldowns: \{ shoot: 0\.4 \}/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
