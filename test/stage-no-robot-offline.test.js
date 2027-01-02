'use strict';
/**
 * A stage with no hardware (profile stream.stage) has no robot to be offline (12-31, a keypad game on /stage/play: after
 * a key the page said "The robot is offline. Nothing you press waits for it"). Space was the panel's Stop as well as the
 * game's A, and Stop went to a robot that does not exist. A stage takes no commands, not even halt; nothing on its panel,
 * embed or overlay says online or offline; a real robot keeps its Stop and its offline word.
 *
 *   node test/stage-no-robot-offline.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

const GAME = `module.exports = {
  meta: { name: 'Keys', input: { tap: false, aim: false, keys: ['up', 'down', 'left', 'right', 'a', 'b'], a: 'Harvest', b: 'Water' } },
  init(world) { world.n = 0; },
  join() {},
  input(world, player, input) { if (input.type === 'key' && input.down !== false) world.n += 1; },
  tick() {},
  view(world) { return { sprites: [], hud: { n: world.n } }; },
};`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const socks = [];
    const get = (p) => fetch(t.base + p, { redirect: 'manual' });
    try {
        const { robot } = await t.robot(alex, { name: 'Keys', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME } });
        assert.strictEqual(made.status, 201, made.text);
        await t.domain.robots.setEmbedPublic(robot.id, true);

        await check('the owner of a stage is offered no command, not even Stop, and a halt is refused without "offline"', async () => {
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const joined = await ws.waitFor((m) => m.type === 'joined');
            assert.strictEqual(joined.role, 'owner');
            assert.deepStrictEqual(joined.allowed_commands, [], 'nothing to send to a robot that is not there');
            ws.send({ type: 'command', id: 'space', kind: 'halt', value: {} });
            const r = await ws.waitFor((m) => m.type === 'command_result' && m.id === 'space');
            assert.strictEqual(r.result, 'refused');
            assert.strictEqual(r.code, 'bot.command_not_allowed');
            assert.doesNotMatch(r.reason, /offline/i);
            // The game still takes the key the panel no longer turns into a Stop.
            await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            ws.send({ type: 'stage_input', id: 'k', input: { type: 'key', key: 'a', down: true } });
            await ws.waitFor((m) => m.type === 'stage_view' && m.view && m.view.hud && m.view.hud.n === 1, 6000);
        });

        await check('the API answers the same: no offline for a stage', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/commands`, { user: alex, body: { id: 'api-halt', kind: 'halt', value: {} } });
            assert.notStrictEqual(r.status, 409, r.text);
            assert.doesNotMatch(r.text, /offline/i);
        });

        await check('its embed (panel and overlay, the /stage/play page) has no online pill, no offline note and no offline chip', async () => {
            const play = await get(`/stage/play/${robot.id}`);
            assert.strictEqual(play.status, 302);
            for (const p of [`/panel/${robot.id}/embed`, play.headers.get('location')]) {
                const res = await get(p);
                assert.strictEqual(res.status, 200, p);
                const html = await res.text();
                assert.match(html, /<main id="panel"[^>]* data-stage[ >]/, `${p} marks the stage`);
                assert.doesNotMatch(html, /data-online-pill|data-owner-offline|data-bot-away|offline/i, `${p} says nothing of online or offline`);
            }
        });

        await check('panel.js never paints offline on a stage and Space is the game\'s there', () => {
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8');
            assert.match(js, /const NO_ROBOT = 'stage' in main\.dataset;/);
            assert.match(js, /if \(e\.code === 'Space' && !NO_ROBOT\) \{ e\.preventDefault\(\); stopDrive\(\); return; \}/);
            assert.match(js, /const now = NO_ROBOT \? 'online' : onlineNow\(state\);\n\s+if \(!NO_ROBOT\) \{\n\s+setOnline\(/);
            const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8');
            assert.match(doc, /A stage with no hardware \(profile `stream\.stage`\) has no robot: it takes no robot commands, not even Stop/);
        });

        await check('a real robot keeps its Stop and still says it is offline', async () => {
            const { robot: rover } = await t.robot(alex, { name: 'Rover' });
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: rover.id });
            const joined = await ws.waitFor((m) => m.type === 'joined');
            assert.ok(joined.allowed_commands.includes('halt'));
            ws.send({ type: 'command', id: 'stop', kind: 'halt', value: {} });
            const r = await ws.waitFor((m) => m.type === 'command_result' && m.id === 'stop');
            assert.strictEqual(r.code, 'bot.device_offline');
            await t.domain.robots.setEmbedPublic(rover.id, true);
            const html = await (await get(`/panel/${rover.id}/embed`)).text();
            assert.match(html, /data-online-pill/);
            assert.doesNotMatch(html, /<main id="panel"[^>]* data-stage[ >]/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
