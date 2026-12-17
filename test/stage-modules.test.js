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
const { loadGame, resolveModules } = require('../server/stage/local-game');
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

        // ── Task G: people's own modules ────────────────────────────────────────────────────────────────────────────
        const bob = t.network.newUser('bob');
        const modsUrl = '/api/v1/stage/modules';
        const V1 = "module.exports = { version: 1, label: 'one', apply: (n) => n + 1 };";
        const V2 = "module.exports = { version: 2, label: 'two', apply: (n) => n + 2 };";
        const GAME_EXACT = "const s = require('@alex/schools@1'); module.exports = { meta: { name: 'Exact' }, view() { return { hud: { version: s.version, n: s.apply(3) } }; } };";
        const GAME_NEWEST = "const s = require('@alex/schools'); module.exports = { meta: { name: 'Newest' }, view() { return { hud: { version: s.version, n: s.apply(3) } }; } };";
        const pub = (user, body) => t.call('POST', modsUrl, { user, body });

        await check('publish a module: versions are numbered and immutable; its versions and each code can be read', async () => {
            const one = await pub(alex, { name: 'schools', code: V1, about: 'A school helper' });
            assert.strictEqual(one.status, 201, one.text);
            assert.deepStrictEqual([one.json.module.owner, one.json.module.name, one.json.module.version, one.json.module.ref, one.json.module.about], ['alex', 'schools', 1, '@alex/schools@1', 'A school helper']);
            const two = await pub(alex, { name: 'schools', code: V2, about: 'Second version' });
            assert.strictEqual(two.status, 201, two.text);
            assert.strictEqual(two.json.module.version, 2);
            const list = await t.call('GET', `${modsUrl}/@alex/schools`);
            assert.strictEqual(list.status, 200, list.text);
            assert.deepStrictEqual(list.json.versions.map((v) => [v.version, v.about]), [[2, 'Second version'], [1, 'A school helper']]);
            const first = await t.call('GET', `${modsUrl}/@alex/schools/1`);
            assert.strictEqual(first.status, 200, first.text);
            assert.strictEqual(first.json.code, V1, 'version 1 never changes after version 2');
            assert.strictEqual((await t.call('GET', `${modsUrl}/@alex/schools/2`)).json.code, V2);
            const missing = await t.call('GET', `${modsUrl}/@alex/schools/9`);
            assert.strictEqual(missing.status, 404);
            assert.match(missing.json.detail, /module @alex\/schools@9 not found/);
            const noMod = await t.call('GET', `${modsUrl}/@alex/nope`);
            assert.strictEqual(noMod.status, 404);
            assert.match(noMod.json.detail, /module @alex\/nope not found/);
            // The same calls without the /v1 prefix (the path people and agents are told).
            const aliasList = await t.call('GET', '/api/stage/modules/@alex/schools');
            assert.strictEqual(aliasList.status, 200, aliasList.text);
            assert.deepStrictEqual(aliasList.json.versions.map((v) => v.version), [2, 1]);
            const aliasPub = await t.call('POST', '/api/stage/modules', { user: bob, body: { name: 'alias', code: 'module.exports = { alias: true };' } });
            assert.strictEqual(aliasPub.status, 201, aliasPub.text);
            assert.strictEqual(aliasPub.json.module.ref, '@bob/alias@1');
        });

        await check('nobody can publish under someone else\'s name; publishing needs a signed-in person', async () => {
            const body = { name: 'schools', code: 'module.exports = { version: 99 };' };
            const byOwner = await pub(bob, { ...body, owner: 'alex' });
            assert.strictEqual(byOwner.status, 403, byOwner.text);
            assert.match(byOwner.json.detail, /your own name/);
            const byPath = await pub(bob, { ...body, name: '@alex/schools' });
            assert.strictEqual(byPath.status, 403, byPath.text);
            const byUsername = await pub(bob, { ...body, username: 'alex' });
            assert.strictEqual(byUsername.status, 403, byUsername.text);
            const anon = await t.call('POST', modsUrl, { token: null, body });
            assert.strictEqual(anon.status, 401, anon.text);
            const list = await t.call('GET', `${modsUrl}/@alex/schools`);
            assert.deepStrictEqual(list.json.versions.map((v) => v.version), [2, 1], 'no version was added under alex');
            // Bob may publish his own module.
            assert.strictEqual((await pub(bob, { name: 'schools', code: 'module.exports = { version: 1 };' })).status, 201);
            assert.strictEqual((await t.call('GET', `${modsUrl}/@bob/schools`)).status, 200);
            // A service with bot.robot.manage acting for alex publishes under alex; without the capability it is refused.
            const asService = await t.call('POST', modsUrl, { cap: ['bot.robot.manage'], sub: 'svc:actor', headers: { 'X-OV-Subject': alex.subject }, body: { name: 'svcmod', code: 'module.exports = { svc: true };' } });
            assert.strictEqual(asService.status, 201, asService.text);
            assert.strictEqual(asService.json.module.ref, '@alex/svcmod@1');
            const noCap = await t.call('POST', modsUrl, { cap: ['bot.robot.read'], sub: 'svc:actor', headers: { 'X-OV-Subject': alex.subject }, body: { name: 'svcno', code: 'module.exports = {};' } });
            assert.strictEqual(noCap.status, 403, noCap.text);
        });

        await check('a renamed publisher retains its module path and a new username holder gets a separate namespace', async () => {
            const first = t.network.newUser('samename');
            const second = t.network.newUser('samename');
            assert.notStrictEqual(first.subject, second.subject, 'two subjects share one username');
            const one = await pub(first, { name: 'twin', code: 'module.exports = { owner: 1 };' });
            assert.strictEqual(one.status, 201, one.text);
            assert.strictEqual(one.json.module.ref, '@samename/twin@1');
            t.network.renameUser(first, 'renamed');
            const other = await pub(second, { name: 'twin', code: 'module.exports = { owner: 2 };' });
            assert.strictEqual(other.status, 201, other.text);
            assert.strictEqual(other.json.module.ref, `@ov.${second.subject.toLowerCase()}/twin@1`);
            const second2 = await pub(first, { name: 'twin', code: 'module.exports = { owner: 1, v: 2 };' });
            assert.strictEqual(second2.status, 201, second2.text);
            assert.strictEqual(second2.json.module.ref, '@samename/twin@2');
            const hits = await t.call('GET', `${modsUrl}?q=renamed&limit=1`, { token: null });
            assert.strictEqual(hits.status, 200, hits.text);
            assert.strictEqual(hits.json.modules[0]?.ref, '@samename/twin@2');
            assert.strictEqual(hits.json.modules[0]?.author.toLowerCase(), 'renamed');
            const rows = await t.db.many('SELECT version, owner_username, owner_subject FROM stage_modules WHERE owner_username = $1 AND name = $2 ORDER BY version', ['samename', 'twin']);
            assert.deepStrictEqual(rows.map((r) => [Number(r.version), r.owner_subject]), [[1, first.subject], [2, first.subject]]);
        });

        await check('publish → require → run with the local game; an exact version vs the newest', async () => {
            const lookup = (owner, name, version) => t.domain.stage.moduleResolve(owner, name, version);
            const exactGraph = await resolveModules(GAME_EXACT, lookup);
            assert.deepStrictEqual(exactGraph.refs, ['@alex/schools@1']);
            const exactGame = loadGame(GAME_EXACT, exactGraph);
            assert.deepStrictEqual(exactGame.view(), { hud: { version: 1, n: 4 } });
            const newestGraph = await resolveModules(GAME_NEWEST, lookup);
            assert.deepStrictEqual(newestGraph.refs, ['@alex/schools@2']);
            const newestGame = loadGame(GAME_NEWEST, newestGraph);
            assert.deepStrictEqual(newestGame.view(), { hud: { version: 2, n: 5 } });
        });

        await check('the sandbox resolves modules too: exact vs newest, and a saved game records and credits its modules', async () => {
            const { robot: stage } = await t.robot(alex, { name: 'Modules', profile_id: 'stream.stage' });
            const sbase = `/api/v1/robots/${stage.id}/stage`;
            const exact = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: GAME_EXACT } });
            assert.strictEqual(exact.json.ok, true, exact.text);
            assert.deepStrictEqual([exact.json.view.hud, exact.json.modules], [{ version: 1, n: 4 }, ['@alex/schools@1']]);
            const newest = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: GAME_NEWEST } });
            assert.strictEqual(newest.json.ok, true, newest.text);
            assert.deepStrictEqual([newest.json.view.hud, newest.json.modules], [{ version: 2, n: 5 }, ['@alex/schools@2']]);
            const made = await t.call('POST', `${sbase}/elements`, { user: alex, body: { kind: 'game', name: 'Uses school', code: GAME_NEWEST } });
            assert.strictEqual(made.status, 201, made.text);
            assert.deepStrictEqual(made.json.element.modules, ['@alex/schools@2']);
            const all = await t.call('GET', sbase, { user: alex });
            assert.deepStrictEqual(all.json.elements.find((e) => e.kind === 'game').modules, ['@alex/schools@2']);
            const played = await t.call('POST', `${sbase}/play`, { user: alex, body: { seconds: 2 } });
            assert.strictEqual(played.json.ok, true, played.text);
            assert.deepStrictEqual(played.json.frames.find(Boolean).hud, { version: 2, n: 5 });
        });

        await check('GET modules: public list newest first with version, author, about and used-by counts; search and limit', async () => {
            const { robot: r2 } = await t.robot(alex, { name: 'Second', profile_id: 'stream.stage' });
            const saved = await t.call('POST', `/api/v1/robots/${r2.id}/stage/elements`, { user: alex, body: { kind: 'game', name: 'Exact uses', code: GAME_EXACT } });
            assert.strictEqual(saved.status, 201, saved.text);
            assert.deepStrictEqual(saved.json.element.modules, ['@alex/schools@1']);
            const { robot: r3 } = await t.robot(alex, { name: 'Plain', profile_id: 'stream.stage' });
            const plain = await t.call('POST', `/api/v1/robots/${r3.id}/stage/elements`, { user: alex, body: { kind: 'game', name: 'Plain', code: "module.exports = { meta: { name: 'Plain' }, view() { return { hud: { n: 1 } }; } };" } });
            assert.strictEqual(plain.status, 201, plain.text);
            const list = await t.call('GET', '/api/stage/modules', { token: null });
            assert.strictEqual(list.status, 200, list.text);
            const mods = list.json.modules;
            assert.ok(Array.isArray(mods) && mods.length >= 4);
            const schools = mods.find((m) => m.owner === 'alex' && m.name === 'schools');
            assert.deepStrictEqual([schools.version, schools.author, schools.about, schools.used_by, schools.ref], [2, 'Alex', 'Second version', 2, '@alex/schools@2']);
            assert.strictEqual(mods.filter((m) => m.owner === 'alex' && m.name === 'schools').length, 1, 'one entry per module at its newest version');
            assert.ok(!JSON.stringify(mods).includes('module.exports'), 'the list carries no code');
            assert.ok(mods.every((m) => typeof m.used_by === 'number' && m.owner && m.name && m.version >= 1));
            const byName = await t.call('GET', '/api/v1/stage/modules?q=school', { token: null });
            assert.deepStrictEqual(byName.json.modules.map((m) => `${m.owner}/${m.name}`).sort(), ['alex/schools', 'bob/schools']);
            const byAuthor = await t.call('GET', '/api/stage/modules?q=BOB', { token: null });
            assert.ok(byAuthor.json.modules.length >= 2 && byAuthor.json.modules.every((m) => m.owner === 'bob'));
            assert.ok(byAuthor.json.modules.some((m) => m.name === 'schools') && byAuthor.json.modules.some((m) => m.name === 'alias'));
            const none = await t.call('GET', '/api/v1/stage/modules?q=nomatchhere', { token: null });
            assert.deepStrictEqual(none.json.modules, []);
            const one = await t.call('GET', '/api/v1/stage/modules?limit=1', { token: null });
            assert.strictEqual(one.json.modules.length, 1);
            // Newest first: publishing the newest module makes it first.
            t.clock.offset += 5000;
            const newer = await pub(alex, { name: 'newest', code: 'module.exports = { newest: true };' });
            t.clock.offset -= 5000;
            assert.strictEqual(newer.status, 201, newer.text);
            const after = await t.call('GET', '/api/v1/stage/modules?limit=5', { token: null });
            assert.deepStrictEqual([after.json.modules[0].owner, after.json.modules[0].name], ['alex', 'newest']);
            assert.strictEqual(after.json.modules[0].used_by, 0);
        });

        await check('stage_module_uses index matches the modules lists across saves, changes, copies and deletes', async () => {
            const owner = t.network.newUser('indexuser');
            const made = await pub(owner, { name: 'indexed', code: 'module.exports = { n: 1 };' });
            assert.strictEqual(made.status, 201, made.text);
            const uses = async (ownerName, name) => Number((await t.db.maybe('SELECT COUNT(*)::int AS n FROM stage_module_uses WHERE owner_username = $1 AND name = $2', [ownerName, name])).n);
            const listEntry = async () => (await t.call('GET', '/api/v1/stage/modules?q=indexed', { token: null })).json.modules.find((m) => m.owner === 'indexuser' && m.name === 'indexed');
            const code = (spec) => `const m = require('${spec}'); module.exports = { meta: { name: 'Indexed' }, view() { return { hud: { n: m.n } }; } };`;
            const r1 = await t.robot(owner, { name: 'Index one', profile_id: 'stream.stage' });
            const r2 = await t.robot(owner, { name: 'Index two', profile_id: 'stream.stage' });
            const r3 = await t.robot(owner, { name: 'Index three', profile_id: 'stream.stage' });
            const g1 = await t.call('POST', `/api/v1/robots/${r1.robot.id}/stage/elements`, { user: owner, body: { kind: 'game', name: 'Indexed', code: code('@indexuser/indexed@1') } });
            assert.strictEqual(g1.status, 201, g1.text);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [1, 1], 'created game indexed');
            const g2 = await t.call('POST', `/api/v1/robots/${r2.robot.id}/stage/elements`, { user: owner, body: { kind: 'game', name: 'Indexed two', code: code('@indexuser/indexed') } });
            assert.strictEqual(g2.status, 201, g2.text);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [2, 2], 'a second game uses it');
            assert.strictEqual((await pub(owner, { name: 'indexed', code: 'module.exports = { n: 2 };' })).status, 201);
            const changed = await t.call('PATCH', `/api/v1/robots/${r1.robot.id}/stage/elements/${g1.json.element.id}`, { user: owner, body: { code: code('@indexuser/indexed') } });
            assert.strictEqual(changed.status, 200, changed.text);
            assert.deepStrictEqual(changed.json.element.modules, ['@indexuser/indexed@2']);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [2, 2], 'changing version keeps one use for that game');
            const plain = await t.call('PATCH', `/api/v1/robots/${r2.robot.id}/stage/elements/${g2.json.element.id}`, { user: owner, body: { code: "module.exports = { meta: { name: 'Plain' }, view() { return { hud: { n: 0 } }; } };" } });
            assert.strictEqual(plain.status, 200, plain.text);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [1, 1], 'a game saved without modules leaves the index');
            const copied = await t.call('POST', `/api/v1/robots/${r3.robot.id}/stage/copy`, { user: owner, body: { from: r1.robot.id } });
            assert.strictEqual(copied.status, 200, copied.text);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [2, 2], 'copying a stage copies its module uses');
            const copiedGame = (await t.call('GET', `/api/v1/robots/${r3.robot.id}/stage`, { user: owner })).json.elements.find((e) => e.kind === 'game');
            assert.deepStrictEqual(copiedGame.modules, ['@indexuser/indexed@2']);
            assert.strictEqual((await t.call('DELETE', `/api/v1/robots/${r3.robot.id}/stage/elements/${copiedGame.id}`, { user: owner })).status, 204);
            assert.deepStrictEqual([await uses('indexuser', 'indexed'), (await listEntry()).used_by], [1, 1], 'deleting the game removes its use');
            const all = await t.call('GET', '/api/v1/stage/modules?limit=100', { token: null });
            const rows = await t.db.many('SELECT owner_username, name, COUNT(*)::int AS n FROM stage_module_uses GROUP BY owner_username, name');
            const counts = new Map(rows.map((r) => [`@${r.owner_username}/${r.name}`.toLowerCase(), Number(r.n)]));
            for (const m of all.json.modules) assert.strictEqual(m.used_by, counts.get(`@${m.owner}/${m.name}`.toLowerCase()) || 0, `${m.owner}/${m.name} count matches the index`);
        });

        await check('the Stage editor page and panel API expose the Modules browser and publish with the owner\'s session', async () => {
            const { robot: uiRobot } = await t.robot(alex, { name: 'UI', profile_id: 'stream.stage' });
            const cookie = { Cookie: `ov_token=${t.network.signUser(alex)}` };
            const page = await fetch(`${t.base}/panel/${uiRobot.id}/stage`, { headers: cookie });
            assert.strictEqual(page.status, 200);
            const html = await page.text();
            assert.ok(html.includes('data-se-modules') && html.includes('data-se-modules-new') && html.includes('data-user="alex"'));
            assert.ok(html.includes('id="se-modules-h"') && html.includes('Browse modules'));
            const js = await (await fetch(`${t.base}/panel/stage-editor.js`)).text();
            for (const word of ['Search modules by name or author', "Publish a new version", 'se-module-row', "require('@${owner}/${name}@${version}')"]) assert.ok(js.includes(word), word);
            const panelBase = `/panel/${uiRobot.id}/stage/api/modules`;
            const list = await fetch(`${t.base}${panelBase}?q=school`, { headers: cookie });
            assert.strictEqual(list.status, 200);
            assert.ok((await list.json()).modules.some((m) => m.owner === 'alex' && m.name === 'schools'));
            const pub = await fetch(`${t.base}${panelBase}`, { method: 'POST', headers: { ...cookie, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ name: 'panelmod', code: 'module.exports = { panel: true };', about: 'From the editor' }) });
            const text = await pub.text();
            assert.strictEqual(pub.status, 201, text);
            assert.strictEqual(JSON.parse(text).module.ref, '@alex/panelmod@1');
            const cross = await fetch(`${t.base}${panelBase}`, { method: 'POST', headers: { ...cookie, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ name: 'panelno', code: 'module.exports = {};' }) });
            assert.strictEqual(cross.status, 403, 'another site cannot publish with the cookie');
        });

        await check('a missing module and a cycle are refused with clear words', async () => {
            const { robot: errRobot } = await t.robot(alex, { name: 'Errors', profile_id: 'stream.stage' });
            const sbase = `/api/v1/robots/${errRobot.id}/stage`;
            const missing = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: "require('@alex/nope'); module.exports = { view() { return {}; } };" } });
            assert.deepStrictEqual([missing.json.ok, missing.json.error], [false, 'module @alex/nope not found']);
            assert.throws(() => loadGame("require('@alex/nope'); module.exports = { view() { return {}; } };"), /module @alex\/nope not found/);
            assert.strictEqual((await pub(alex, { name: 'cyca', code: "module.exports = require('@alex/cycb@1');" })).status, 201);
            assert.strictEqual((await pub(alex, { name: 'cycb', code: "module.exports = require('@alex/cyca@1');" })).status, 201);
            const cyclic = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: "require('@alex/cyca@1'); module.exports = { view() { return {}; } };" } });
            assert.strictEqual(cyclic.json.ok, false);
            assert.strictEqual(cyclic.json.error, 'cycle @alex/cyca → @alex/cycb → @alex/cyca');
            assert.throws(() => loadGame("require('@alex/cyca@1'); module.exports = { view() { return {}; } };", {
                modules: { '@alex/cyca@1': "module.exports = require('@alex/cycb@1');", '@alex/cycb@1': "module.exports = require('@alex/cyca@1');" },
            }), /cycle @alex\/cyca → @alex\/cycb → @alex\/cyca/);
        });

        await check('modules may nest at most 8 levels deep', async () => {
            const { robot: deepRobot } = await t.robot(alex, { name: 'Deep', profile_id: 'stream.stage' });
            const sbase = `/api/v1/robots/${deepRobot.id}/stage`;
            for (let i = 1; i <= 9; i++) {
                const name = `chain0${i}`;
                const code = i < 9 ? `module.exports = require('@alex/chain0${i + 1}');` : 'module.exports = { deep: true };';
                assert.strictEqual((await pub(alex, { name, code })).status, 201);
            }
            const game = (first) => `const m = require('@alex/chain0${first}'); module.exports = { meta: { name: 'Deep' }, view() { return { hud: { deep: m.deep ? 1 : 0 } }; } };`;
            const tooDeep = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: game(1) } });
            assert.strictEqual(tooDeep.json.ok, false);
            assert.match(tooDeep.json.error, /modules are nested too deep \(at most 8 levels\): @alex\/chain09/);
            const eight = await t.call('POST', `${sbase}/check`, { user: alex, body: { code: game(2) } });
            assert.strictEqual(eight.json.ok, true, eight.text);
            assert.deepStrictEqual(eight.json.view.hud, { deep: 1 });
            assert.strictEqual(eight.json.modules.length, 8, 'chain02 … chain09 is eight levels');
        });

        await check('MCP: stage_module_publish and stage_module_get beside the stage tools', async () => {
            const rpc = async (token, name, args) => {
                const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name, arguments: args } }) });
                return (await res.json()).result;
            };
            const tools = (await (await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools;
            assert.ok(tools.some((x) => x.name === 'stage_module_publish') && tools.some((x) => x.name === 'stage_module_get'));
            const writer = t.network.signDelegated(alex, { scope: 'write' });
            const reader = t.network.signDelegated(alex, { scope: 'read' });
            const published = await rpc(writer, 'stage_module_publish', { name: 'mcptool', code: 'module.exports = { n: 7 };', about: 'From MCP' });
            assert.ok(!published.isError, JSON.stringify(published));
            assert.deepStrictEqual([published.structuredContent.published, published.structuredContent.module.ref], [true, '@alex/mcptool@1']);
            const got = await rpc(reader, 'stage_module_get', { name: 'mcptool' });
            assert.ok(!got.isError, JSON.stringify(got));
            assert.deepStrictEqual([got.structuredContent.version, got.structuredContent.code, got.structuredContent.ref], [1, 'module.exports = { n: 7 };', '@alex/mcptool@1']);
            const old = await rpc(reader, 'stage_module_get', { owner: 'alex', name: 'schools', version: 1 });
            assert.strictEqual(old.structuredContent.code, V1);
            const refused = await rpc(reader, 'stage_module_publish', { name: 'mcpno', code: 'module.exports = {};' });
            assert.strictEqual(refused.isError, true);
        });

        await check('the gallery and editor show "Uses @maticus/schools v2"', async () => {
            const editor = await (await fetch(`${t.base}/panel/stage-editor.js`)).text();
            assert.match(editor, /Uses \$\{list\.join\(', '\)\}/, 'the editor draws the uses line');
            const { renderStageFromGallery } = require('../server/web/render');
            const html = renderStageFromGallery({ listing: { id: 'del_game001', name: 'A game', document: { source: '', modules: ['@maticus/schools@2'] } }, robots: [] });
            assert.ok(html.includes('Uses @maticus/schools v2'), html.slice(0, 500));
        });
    } finally {
        await t.close();
        done();
    }
})();
