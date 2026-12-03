'use strict';
// The person's agent puts things on their stream (the owner, 12-03: "plug in an AI or tell your AI agent to add shit onto
// your stream"): the stage's tools on Bot's /mcp (server/stage/mcp.js). Only the robot's owner; a read grant reads and
// tries code, write saves, removes and uses the game's tools.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    let n = 0;
    const rpc = async (method, params = {}, token = null) => {
        const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const callTool = async (name, args, token) => {
        const r = await rpc('tools/call', { name, arguments: args }, token);
        const res = r.json && r.json.result;
        return { error: res && res.isError ? res.content[0].text : null, value: res && res.structuredContent, raw: r };
    };
    const { robot } = await t.robot(alex, { name: 'Shrimp tank' });
    const agent = t.network.signDelegated(alex, { scope: 'write' });
    const reader = t.network.signDelegated(alex, { scope: 'read' });
    try {
        await check('the instructions teach the game API, and the remove tool is marked destructive', async () => {
            const init = await rpc('initialize', { protocolVersion: '2025-03-26' });
            assert.match(init.json.result.instructions, /module\.exports = \{ meta/);
            const tools = (await rpc('tools/list')).json.result.tools;
            assert.strictEqual(tools.find((x) => x.name === 'stage_element_remove').annotations.destructiveHint, true);
            assert.strictEqual(tools.find((x) => x.name === 'stage_game_check').annotations.readOnlyHint, true);
        });

        let game;
        await check('an agent with a write grant reads the template, puts Shrimp Quest on, adds a counter, and drops food', async () => {
            const tpl = await callTool('stage_template', { template: 'shrimp-quest' }, agent);
            assert.match(tpl.value.code, /Shrimp Quest/);
            const tried = await callTool('stage_game_check', { robot: robot.id, code: tpl.value.code }, reader);
            assert.strictEqual(tried.value.ok, true, 'a read grant tries code');
            const saved = await callTool('stage_element_save', { robot: robot.id, kind: 'game', name: 'Shrimp Quest', props: { template: 'shrimp-quest', settings: { max_players: 25 } } }, agent);
            assert.strictEqual(saved.value.saved, true, JSON.stringify(saved));
            game = saved.value.element;
            assert.strictEqual(game.props.settings.max_players, 25);
            assert.match(saved.value.note, /not public/, 'it says who sees it');
            const counter = await callTool('stage_element_save', { robot: robot.id, kind: 'stat', name: 'Count', props: { label: 'Shrimp', value: 'game.hud.shrimp' }, place: { overlay: { x: 0.8, y: 0.02, w: 0.18, h: 0.1 } } }, agent);
            assert.strictEqual(counter.value.saved, true, JSON.stringify(counter));
            const fed = await callTool('stage_tool', { robot: robot.id, action: 'food', args: { count: 3 } }, agent);
            assert.strictEqual(fed.value.done, true, JSON.stringify(fed));
            const all = await callTool('stage', { robot: robot.id }, reader);
            assert.deepStrictEqual(all.value.elements.map((e) => e.kind), ['game', 'stat']);
            assert.ok(all.value.templates.some((x) => x.id === 'shrimp-quest'));
        });

        await check('broken code is refused in words and not saved; a read grant cannot change the stage', async () => {
            const bad = await callTool('stage_element_save', { robot: robot.id, element: game.id, code: 'module.exports = { view() { return undefinedThing; } };' }, agent);
            assert.deepStrictEqual([bad.value.saved, /Not saved/.test(bad.value.error)], [false, true], JSON.stringify(bad));
            const ro = await callTool('stage_element_remove', { robot: robot.id, element: game.id }, reader);
            assert.match(ro.error, /may only read/);
        });

        await check('only the robot\'s owner: someone else\'s agent learns nothing', async () => {
            const other = t.network.signDelegated(bob, { scope: 'write' });
            const r = await callTool('stage', { robot: robot.id }, other);
            assert.match(r.error, /no robot with that id/);
        });

        await check('the agent removes the game', async () => {
            const r = await callTool('stage_element_remove', { robot: robot.id, element: game.id }, agent);
            assert.strictEqual(r.value.removed, game.id);
        });
    } finally { await t.close(); }
    done();
})();
