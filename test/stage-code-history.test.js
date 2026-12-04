'use strict';
// A game's code history (the stage, 12-03): each change keeps the code it replaced (the last 20), listed without the
// code, one shown with it, and a restore (checked like any new code, a new world, the code it replaces kept too). The
// owner's only; "Back to the template" keeps the custom code it leaves.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const tpl = require('fs').readFileSync(require('path').join(__dirname, '../server/stage/templates/shrimp-quest.js'), 'utf8');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const base = `/api/v1/robots/${robot.id}/stage`;
        const named = (n) => tpl.replace("name: 'Shrimp Quest'", `name: 'Shrimp Quest ${n}'`);
        const made = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' }, code: named(1) } });
        assert.strictEqual(made.status, 201, made.text);
        const game = made.json.element;
        const save = (code) => t.call('PATCH', `${base}/elements/${game.id}`, { user: alex, body: { code } });

        await check('each change keeps the code it replaced; the list has no code, one version has it', async () => {
            assert.strictEqual((await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex })).json.versions.length, 0);
            assert.strictEqual((await save(named(2))).status, 200);
            assert.strictEqual((await save(named(3))).status, 200);
            const list = (await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex })).json;
            assert.deepStrictEqual(list.versions.map((v) => v.revision), [2, 1], 'newest first');
            assert.ok(list.versions.every((v) => v.code === undefined && v.size > 1000 && v.saved_at));
            const one = (await t.call('GET', `${base}/elements/${game.id}/versions/1`, { user: alex })).json;
            assert.match(one.code, /Shrimp Quest 1'/);
        });

        await check('a restore makes it the game again (checked, a new world), keeping the code it replaces', async () => {
            const r = await t.call('POST', `${base}/elements/${game.id}/versions/1/restore`, { user: alex });
            assert.strictEqual(r.status, 200, r.text);
            assert.match(r.json.element.code, /Shrimp Quest 1'/);
            assert.strictEqual(r.json.restored, 1);
            const list = (await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex })).json.versions.map((v) => v.revision);
            assert.deepStrictEqual(list, [3, 2, 1], 'version 3 (what it replaced) kept');
        });

        await check('only the last 20 are kept', async () => {
            // 25 earlier versions on record (written straight in: 25 saves in a row meet the API's own pace limit), then
            // one more save: the oldest go.
            const rows = Array.from({ length: 25 }, (_, i) => 100 + i);
            await Promise.all(rows.map((rev) => t.db.query('INSERT INTO stage_code_versions (element_id, revision, code, size, saved_at) VALUES ($1, $2, $3, $4, now())', [game.id, rev, named(rev), named(rev).length])));
            await t.db.query('UPDATE stage_elements SET revision = 200 WHERE id = $1', [game.id]);
            const r = await save(named(201));
            assert.strictEqual(r.status, 200, r.text);
            const got = await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex });
            assert.strictEqual(got.status, 200, got.text);
            const list = got.json.versions;
            assert.strictEqual(list.length, 20);
            assert.ok(list[0].revision > list[19].revision);
        });

        await check('back to the template keeps the custom code it leaves; only the owner sees any of it', async () => {
            const before = (await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex })).json.versions[0].revision;
            assert.strictEqual((await save(null)).status, 200);
            const after = (await t.call('GET', `${base}/elements/${game.id}/versions`, { user: alex })).json.versions[0].revision;
            assert.ok(after > before);
            assert.strictEqual((await t.call('GET', `${base}/elements/${game.id}/versions`, { user: bob })).status, 403);
            assert.strictEqual((await t.call('GET', `${base}/elements/${game.id}/versions/1`, { user: bob })).status, 403);
            assert.strictEqual((await t.call('POST', `${base}/elements/${game.id}/versions/1/restore`, { user: bob })).status, 403);
            assert.strictEqual((await t.call('GET', `${base}/elements/${game.id}/versions/999`, { user: alex })).status, 404);
        });
    } finally {
        await t.close();
    }
    done();
})();
