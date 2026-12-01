'use strict';
// How the crowd steers, on the owner's page (plan §H2 stage 3): a crowd robot's owner picks the style and the crowd's
// speed, writes a mixer of their own (checked on a sample crowd when saved), replays it, and uses it; all plain forms.
// Nobody else sees the card or may post to it, and a cross-site post is refused.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const get = (p, user) => fetch(t.base + p, { redirect: 'manual', headers: user ? cookie(user) : {} });
    const post = (p, user, form, headers = {}) => fetch(t.base + p, {
        method: 'POST', redirect: 'manual', body: new URLSearchParams(form).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(user ? cookie(user) : {}), ...headers },
    });
    const crowdOf = async (id) => { const r = await t.db.maybe('SELECT limits FROM robots WHERE id = $1', [id]); const l = typeof r.limits === 'string' ? JSON.parse(r.limits) : r.limits; return l.crowd || {}; };

    const { robot } = await t.robot(alex, { name: 'Crowd rover', access_policy: 'crowd', limits: { crowd: { style: 'mixed', cap: 0.5 } } });
    const { robot: plain } = await t.robot(alex, { name: 'Private rover' });

    await check('the card: on a crowd robot\'s owner page only, with the three styles, the speed and a mixer to write', async () => {
        const html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /id="crowd"[\s\S]*How the crowd steers/);
        assert.match(html, /value="tug"[\s\S]*value="last"[\s\S]*value="mixed" checked/);
        assert.match(html, /<option value="0.5" selected>Half<\/option>/);
        assert.match(html, /Write a mixer[\s\S]*function mix\(inputs, config, state\)/, 'the template to start from');
        assert.match(html, /https:\/\/openvibe\.codes\/\?prompt=/, 'ask your agent');
        assert.doesNotMatch(await (await get(`/panel/${plain.id}`, alex)).text(), /How the crowd steers/, 'not on a robot that is not driven by its crowd');
    });

    await check('styles and speed save; a stranger and a cross-site post are refused', async () => {
        const ok = await post(`/robots/${robot.id}/crowd`, alex, { style: 'tug', speed: '0.75' });
        assert.strictEqual(ok.status, 303);
        assert.deepStrictEqual([(await crowdOf(robot.id)).style, (await crowdOf(robot.id)).cap], ['tug', 0.75]);
        assert.strictEqual((await post(`/robots/${robot.id}/crowd`, bob, { style: 'last', speed: '1' })).status, 403);
        assert.strictEqual((await post(`/robots/${robot.id}/crowd`, alex, { style: 'last', speed: '1' }, { Origin: 'https://evil.example' })).status, 403);
        const bad = await post(`/robots/${robot.id}/crowd`, alex, { style: 'chaos', speed: '1' });
        assert.strictEqual(bad.status, 422);
        assert.match(await bad.text(), /choose how the crowd steers/);
    });

    await check('a mixer: refused in words when it fails, saved, replayed, then used from the style list', async () => {
        const broken = await post(`/robots/${robot.id}/mixers`, alex, { name: 'Loop', source: 'function mix() { for (;;) {} }' });
        assert.strictEqual(broken.status, 422);
        const page = await broken.text();
        assert.match(page, /Not saved: it took longer than 15 ms/);
        assert.match(page, /function mix\(\) \{ for \(;;\) \{\} \}/, 'what they wrote stays in the box');
        const saved = await post(`/robots/${robot.id}/mixers`, alex, { name: 'Always back', source: 'function mix() { return { axes: { throttle: -1 } }; }' });
        assert.strictEqual(saved.status, 303);
        const [m] = await t.domain.crowdMixers.list(robot.id);
        let html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /Always back[\s\S]*Not replayed yet/);
        assert.doesNotMatch(html, new RegExp(`value="custom:${m.id}"`), 'not a style until it passed a replay');
        const early = await post(`/robots/${robot.id}/mixers/${m.id}/use`, alex, {});
        assert.strictEqual(early.status, 409);
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/replay`, alex, {})).status, 303);
        html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /Passed a replay of a sample crowd: moved on \d+ of \d+ ticks/);
        assert.match(html, /<figure class="mixer-spark"><svg [^>]*role="img"[\s\S]*?class="spark-mixed"[\s\S]*?class="spark-yours" points="0,/, 'the replay drawn: yours beside Mixed');
        const kept = (await t.domain.crowdMixers.get(robot.id, m.id)).replay.spark;
        assert.ok(kept.yours.length > 1 && kept.yours.length <= 60 && kept.yours.every((v) => v === -0.75), `always back, held to the crowd speed set above (three quarters): ${JSON.stringify(kept.yours.slice(0, 4))}`);
        assert.match(html, new RegExp(`value="custom:${m.id}"`));
        assert.strictEqual((await post(`/robots/${robot.id}/crowd`, alex, { style: `custom:${m.id}`, speed: '0.5' })).status, 303);
        assert.deepStrictEqual([(await crowdOf(robot.id)).style, (await crowdOf(robot.id)).mixer], ['custom', m.id]);
        html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /Always back <span class="pill">In use<\/span>/);
        // New code takes it off the road until it is replayed again.
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}`, alex, { name: 'Always back', source: 'function mix() { return { axes: { throttle: -0.5 } }; }' })).status, 303);
        html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /Always back[\s\S]*Not replayed yet/);
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/remove`, alex, {})).status, 303);
        assert.strictEqual((await crowdOf(robot.id)).style, 'mixed', 'removing the mixer in use goes back to Mixed');
        assert.strictEqual((await t.domain.crowdMixers.list(robot.id)).length, 0);
    });

    await t.close();
    done();
})();
