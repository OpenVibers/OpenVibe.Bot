'use strict';
/**
 * Dev mode (12-10, Maticus's write-up: "run your game against 20 simulated players, an error console with the line
 * that threw, tick-time"): POST …/stage/play takes players (1 to 20), the crowd all joins and presses the game's own
 * buttons, the tally says how long a step took against its budget, and an error in a handler names the game's line.
 *
 *   node test/stage-dev-mode.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

const GAME = `module.exports = {
  meta: { name: 'Crowd', input: { tap: true, keys: [], buttons: [{ key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot' }] } },
  init(world) { world.p = {}; world.presses = 0; },
  join(world, player) { world.p[player.id] = 1; },
  leave(world, player) { delete world.p[player.id]; },
  input(world, player, input) { if (input.type === 'button' && input.down) world.presses += 1; },
  tick() {},
  view(world) { return { sprites: Object.keys(world.p).map((id) => ({ id, player: id, x: 0.5, y: 0.5 })), hud: { players: Object.keys(world.p).length, presses: world.presses } }; },
};`;

// Throws on line 6 of the game (counted from module.exports on line 1) when a tap arrives.
const BROKEN = `module.exports = {
  meta: { name: 'Broken', input: { tap: true } },
  init(world) { world.n = 0; },
  join() {},
  input(world, player, input) {
    if (input.type === 'tap') world.missing.count += 1;
  },
  tick() {},
  view(world) { return { sprites: [], hud: { n: world.n } }; },
};`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const play = (body) => t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body });

        await check('20 pretend viewers: all join, press the game\'s buttons, and the step time is told', async () => {
            const r = await play({ code: GAME, seconds: 12, players: 20 });
            assert.strictEqual(r.status, 200, r.text);
            const tally = r.json.tally;
            assert.strictEqual(r.json.ok, true, r.json.error);
            assert.strictEqual(tally.players, 20);
            assert.strictEqual(tally.hud.players, 20, 'every pretend viewer is in the game by the end');
            assert.ok(tally.hud.presses > 0, 'they pressed its own buttons');
            assert.strictEqual(tally.buttons, true);
            assert.strictEqual(tally.step_ms.budget, 100, 'ten steps a second: 100 ms a step');
            assert.ok(tally.step_ms.avg >= 0 && tally.step_ms.max >= tally.step_ms.avg, JSON.stringify(tally.step_ms));
        });

        await check('more than 20 is held to 20; none is the usual three', async () => {
            assert.strictEqual((await play({ code: GAME, seconds: 6, players: 500 })).json.tally.players, 20);
            assert.strictEqual((await play({ code: GAME, seconds: 6 })).json.tally.players, 3);
        });

        await check('an error in a handler names the game\'s line', async () => {
            const r = await play({ code: BROKEN, seconds: 4 });
            assert.strictEqual(r.json.ok, false);
            assert.match(r.json.error, /^input: .*\(line 6\)$/, r.json.error);
        });

        await check('the Stage page offers Try with 20 and says the step time', async () => {
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
            assert.match(js, /text: 'Try with 20'/);
            assert.match(js, /tryCrowd\.addEventListener\('click', \(\) => tryWith\(20\)\)/);
            assert.match(js, /A step took \$\{sm\.avg\} ms on average and \$\{sm\.max\} ms at most, of the \$\{sm\.budget\} ms it has/);
        });
    } finally {
        await t.close();
        done();
    }
})();
