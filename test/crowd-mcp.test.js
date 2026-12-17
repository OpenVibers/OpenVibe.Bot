'use strict';
// The person's agent writes their robot's crowd mixers (plan §H2 stage 3: "the agent writing straight into the API with a
// delegated token"): POST /mcp takes the person's own token or a delegated one naming Bot (what Network's Connect mints
// per call), never a cookie. Only the robot's owner; a read grant reads, write saves and replays; use drives the crowd and
// is marked destructive, so Network asks the person first. A delegated token for another service is refused.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    let n = 0;
    const rpc = async (method, params = {}, token = null, extra = {}) => {
        const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const callTool = async (name, args, token) => {
        const r = await rpc('tools/call', { name, arguments: args }, token);
        const res = r.json && r.json.result;
        return { error: res && res.isError ? res.content[0].text : null, value: res && res.structuredContent, raw: r };
    };
    const { robot } = await t.robot(alex, { name: 'Crowd rover', access_policy: 'crowd', limits: { crowd: { style: 'mixed', cap: 0.5 } } });
    const agent = t.network.signDelegated(alex, { scope: 'write' });
    const reader = t.network.signDelegated(alex, { scope: 'read' });

    await check('the tools, open to list; use is marked destructive so Network asks the person', async () => {
        const r = await rpc('tools/list');
        const names = r.json.result.tools.map((x) => x.name);
        assert.deepStrictEqual(names.slice(0, 5), ['robots', 'crowd_mixers', 'crowd_mixer_save', 'crowd_mixer_replay', 'crowd_mixer_use']);
        // The stage's tools share the endpoint (server/stage/mcp.js; test/stage-mcp.test.js).
        assert.deepStrictEqual(names.slice(5), ['stage', 'stage_template', 'stage_game_check', 'stage_element_save', 'stage_element_remove', 'stage_asset_add', 'stage_pack_import', 'stage_tool', 'stage_module_publish', 'stage_module_get', 'stage_gallery', 'stage_gallery_use']);
        const use = r.json.result.tools.find((x) => x.name === 'crowd_mixer_use');
        assert.strictEqual(use.annotations.destructiveHint, true);
        assert.strictEqual(r.json.result.tools.find((x) => x.name === 'stage_module_publish').annotations.destructiveHint, true, 'publishing a module is marked destructive so Network asks the person');
        assert.strictEqual(r.json.result.tools.find((x) => x.name === 'robots').annotations.readOnlyHint, true);
        assert.strictEqual((await fetch(`${t.base}/mcp`)).status, 405);
    });

    await check('an agent with a write grant saves, replays and uses a mixer, as the owner', async () => {
        const mine = await callTool('robots', {}, agent);
        assert.deepStrictEqual(mine.value.robots.map((x) => [x.id, x.crowd_steers, x.style]), [[robot.id, true, 'mixed']]);
        const broken = await callTool('crowd_mixer_save', { robot: robot.id, name: 'Loop', source: 'function mix() { for (;;) {} }' }, agent);
        assert.deepStrictEqual([broken.value.saved, /took longer than 15 ms/.test(broken.value.error)], [false, true], 'refused in words, as on the page');
        const saved = await callTool('crowd_mixer_save', { robot: robot.id, name: 'Gentle', description: 'A slow push', source: 'function mix(inputs) { return { axes: { throttle: inputs.length ? 0.3 : 0 }, why: "gentle" }; }' }, agent);
        assert.strictEqual(saved.value.saved, true, JSON.stringify(saved));
        const id = saved.value.mixer.id;
        const early = await callTool('crowd_mixer_use', { robot: robot.id, mixer: id }, agent);
        assert.match(early.error, /Replay it first/);
        const played = await callTool('crowd_mixer_replay', { robot: robot.id, mixer: id }, agent);
        assert.strictEqual(played.value.replay.ok, true, JSON.stringify(played.value));
        assert.strictEqual(played.value.replay.crowd, 'a sample crowd of three');
        assert.ok(played.value.replay.ticks > 0 && played.value.replay.moved_on > 0);
        const used = await callTool('crowd_mixer_use', { robot: robot.id, mixer: id }, agent);
        assert.deepStrictEqual(used.value, { mixer: id, in_use: true, robot: robot.id });
        const listed = await callTool('crowd_mixers', { robot: robot.id }, reader);
        assert.deepStrictEqual(listed.value.mixers.map((m) => [m.name, m.in_use, m.replay.ok]), [['Gentle', true, true]]);
        // New code takes it off the road until replayed again (its replay is gone), as on the page.
        const again = await callTool('crowd_mixer_save', { robot: robot.id, mixer: id, name: 'Gentle', source: 'function mix() { return { axes: { throttle: 0.2 } }; }' }, agent);
        assert.strictEqual(again.value.mixer.replay, null);
    });

    await check('a read grant only reads; another person, no token, or a token for another service gets nothing', async () => {
        const ro = await callTool('crowd_mixer_save', { robot: robot.id, name: 'Nope', source: 'function mix() { return { axes: {} }; }' }, reader);
        assert.match(ro.error, /may only read/);
        const theirs = await callTool('crowd_mixers', { robot: robot.id }, t.network.signDelegated(bob));
        assert.match(theirs.error, /You have no robot with that id/);
        const none = await callTool('robots', {});
        assert.match(none.error, /connect OpenVibe Bot on the Apps page/);
        const elsewhere = await callTool('robots', {}, t.network.signDelegated(alex, { svc: ['design'] }));
        assert.match(elsewhere.error, /connect OpenVibe Bot/, 'a delegated token naming another service is not a person here');
        const own = await callTool('robots', {}, t.network.signUser(alex));
        assert.strictEqual(own.value.robots.length, 1, 'the person\'s own sign-in works too');
        const cookieOnly = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `ov_token=${t.network.signUser(alex)}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'robots', arguments: {} } }) });
        assert.match((await cookieOnly.json()).result.content[0].text, /connect OpenVibe Bot/, 'never a cookie');
        const bad = await callTool('crowd_mixers', { robot: 'nope' }, agent);
        assert.match(bad.error, /"robot" is not right/);
    });

    await check('a delegated token is refused everywhere else in Bot', async () => {
        const api = await fetch(`${t.base}/api/v1/robots`, { headers: { Authorization: `Bearer ${agent}` } });
        assert.strictEqual(api.status, 401, 'the API keeps refusing it');
    });

    await t.close();
    done();
})();
