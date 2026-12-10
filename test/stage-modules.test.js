'use strict';
/**
 * Modules for games (12-10, Maticus's write-up: "a game may import shared parts"): require('stage/meters'),
 * require('stage/school') and require('stage/hunt') beside the kit, in Bot's sandbox and in plain Node, a major version
 * allowed (stage/school@1), anything else refused by name. Each module does what its header says.
 *
 *   node test/stage-modules.test.js
 */
const assert = require('assert');
const meters = require('../server/stage/lib/meters');
const school = require('../server/stage/lib/school');
const hunt = require('../server/stage/lib/hunt');
const { loadGame } = require('../server/stage/local-game');
const { boot, check, done } = require('./helpers/app');

// A living tank: shrimp with air and poop, a school of fish, an octopus that hunts the shrimp.
const TANK = `const meters = require('stage/meters');
const school = require('stage/school@1');
const hunt = require('stage/hunt');
const AIR = { key: 'air', label: 'Air', color: '#5fb8e0', start: 1, rate: -0.05, alertBelow: 0.2 };
const POOP = { key: 'poop', label: 'Poop', color: '#b07a3c', start: 0, rate: 0.02, alertAbove: 0.8 };
module.exports = {
  meta: { name: 'Tank', input: { tap: true } },
  init(world) {
    world.shrimp = {}; world.caught = 0;
    world.fish = Array.from({ length: 8 }, (_, i) => ({ id: 'f' + i, x: 0.2 + (i % 4) * 0.15, y: 0.3 + Math.floor(i / 4) * 0.2 }));
    world.octo = { x: 0.9, y: 0.8 };
  },
  join(world, player) { world.shrimp[player.id] = { id: player.id, x: 0.5, y: 0.5 }; meters.add(world, player.id, [AIR, POOP]); },
  leave(world, player) { delete world.shrimp[player.id]; meters.remove(world, player.id); },
  input(world, player, input) { const s = world.shrimp[player.id]; if (s && input.type === 'tap') { s.x = input.x; s.y = input.y; meters.set(world, player.id, 'air', 1); } },
  tick(world, dt, ctx) {
    meters.tick(world, dt);
    school.step(world.fish, dt, { avoid: [{ x: world.octo.x, y: world.octo.y, r: 0.1 }] });
    const got = hunt.step(world.octo, Object.values(world.shrimp), dt, { speed: 0.4, sight: 1, random: ctx.random });
    if (got) { world.caught += 1; world.octo.x = 0.9; world.octo.y = 0.8; }
  },
  view(world) {
    const ids = Object.keys(world.shrimp);
    return {
      sprites: [...ids.map((id) => ({ id, player: id, x: world.shrimp[id].x, y: world.shrimp[id].y })), ...world.fish.map((f) => ({ id: f.id, x: f.x, y: f.y, flip: f.flip })), { id: 'octo', x: world.octo.x, y: world.octo.y }],
      hud: { caught: world.caught },
      players: Object.fromEntries(ids.map((id) => [id, { meters: meters.of(world, id) }])),
    };
  },
};`;

(async () => {
    await check('meters: added once, moved by their rate, held to 0..1, alerts, drawn as players[id].meters', async () => {
        const w = {};
        meters.add(w, 'a', [{ key: 'air', label: 'Air', color: '#5fb8e0', start: 1, rate: -0.5, alertBelow: 0.2 }, { key: 'poop', start: 0, rate: 0, alertAbove: 0.8 }]);
        meters.tick(w, 1);
        assert.strictEqual(meters.get(w, 'a', 'air'), 0.5);
        meters.tick(w, 1.8);
        assert.strictEqual(meters.get(w, 'a', 'air'), 0);
        assert.strictEqual(meters.empty(w, 'a', 'air'), true);
        assert.strictEqual(meters.change(w, 'a', 'poop', 0.9), 0.9);
        assert.deepStrictEqual(meters.of(w, 'a'), [
            { key: 'air', label: 'Air', v: 0, color: '#5fb8e0', alert: true },
            { key: 'poop', label: 'poop', v: 0.9, alert: true },
        ]);
        meters.set(w, 'a', 'air', 0.7);
        meters.add(w, 'a', [{ key: 'air', start: 1, rate: 0 }]);
        assert.strictEqual(meters.get(w, 'a', 'air'), 0.7, 'a rejoin keeps the value');
        assert.deepStrictEqual(JSON.parse(JSON.stringify(w)), w, 'plain data: a snapshot keeps them');
        meters.remove(w, 'a');
        assert.deepStrictEqual(meters.of(w, 'a'), []);
    });

    await check('school: stays in the area, keeps apart, swims together, flees what it avoids', async () => {
        const fish = Array.from({ length: 12 }, (_, i) => ({ x: 0.45 + (i % 4) * 0.01, y: 0.45 + Math.floor(i / 4) * 0.01 }));
        for (let i = 0; i < 300; i++) school.step(fish, 0.1, { avoid: [{ x: 0.5, y: 0.5, r: 0.05 }] });
        for (const f of fish) assert.ok(f.x >= 0.03 && f.x <= 0.97 && f.y >= 0.06 && f.y <= 0.94, 'inside the area');
        let close = 0;
        for (const a of fish) for (const b of fish) if (a !== b && Math.hypot(a.x - b.x, a.y - b.y) < 0.012) close += 1;
        assert.ok(close <= 4, `kept apart (${close} pairs very close)`);
        const meanV = fish.reduce((s, f) => [s[0] + f.vx, s[1] + f.vy], [0, 0]).map((v) => v / fish.length);
        const together = fish.filter((f) => f.vx * meanV[0] + f.vy * meanV[1] > 0).length;
        assert.ok(together >= 8, `most swim the same way (${together} of 12)`);
        const again = Array.from({ length: 12 }, (_, i) => ({ x: 0.45 + (i % 4) * 0.01, y: 0.45 + Math.floor(i / 4) * 0.01 }));
        for (let i = 0; i < 300; i++) school.step(again, 0.1, { avoid: [{ x: 0.5, y: 0.5, r: 0.05 }] });
        assert.deepStrictEqual(again, fish, 'the same school swims the same way');
    });

    await check('hunt: chases the nearest prey it sees, catches within reach, rests, wanders with the game\'s random', async () => {
        const h = { x: 0.1, y: 0.1 };
        const prey = [{ id: 'far', x: 0.9, y: 0.9 }, { id: 'near', x: 0.3, y: 0.1 }, { id: 'hidden', x: 0.2, y: 0.1, safe: true }];
        let got = null; let steps = 0;
        while (!got && steps < 100) { got = hunt.step(h, prey, 0.1, { speed: 0.2, sight: 0.5, reach: 0.03, rest: 1 }); steps += 1; }
        assert.strictEqual(got && got.id, 'near', 'the nearest it can see (not one that is safe)');
        assert.strictEqual(h.rest, 1);
        assert.strictEqual(hunt.step(h, prey, 0.5, {}), null, 'resting');
        let r = 0.25; const random = () => { r = (r * 7 + 0.13) % 1; return r; };
        const lone = { x: 0.5, y: 0.5 };
        hunt.step(lone, [], 0.1, { random });
        assert.ok(lone.wander && lone.wander.x >= 0.1 && lone.wander.x <= 0.9, 'wanders to a point in the tank');
    });

    await check('plain Node: a game requires them by name, a major version allowed, anything else refused', async () => {
        const g = loadGame(TANK);
        assert.strictEqual(typeof g.tick, 'function');
        assert.throws(() => loadGame("require('stage/nope')"), /a game can require stage\/kit, stage\/meters, stage\/school, stage\/hunt \(not stage\/nope\)/);
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await check('the sandbox: a tank game with all three plays, and its players get their meters', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body: { code: TANK, seconds: 8, players: 3 } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.ok, true, r.json.error);
            assert.strictEqual(r.json.tally.players, 3);
            assert.ok(r.json.tally.sprites >= 3 + 8 + 1, 'shrimp, fish and the octopus are drawn');
        });
        await check('the sandbox refuses a module it does not have, by name', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body: { code: "require('stage/nope'); module.exports = { view() { return {}; } };", seconds: 2 } });
            assert.strictEqual(r.json.ok, false);
            assert.match(r.json.error, /a game can require stage\/kit, stage\/meters, stage\/school, stage\/hunt \(not stage\/nope\)/);
        });
    } finally {
        await t.close();
        done();
    }
})();
