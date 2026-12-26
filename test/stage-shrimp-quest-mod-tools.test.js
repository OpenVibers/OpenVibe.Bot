'use strict';
/**
 * A Mod on Shrimp Quest (plan card 84, GAMES-01): a Mod uses the game's declared owner tools (meta.tools: food, stir,
 * clear), an owner button the owner placed, and Bot's Remove and Reset, and nothing else the game's code might answer.
 * A tool named after the robot's controls (drive, stop, headlight) is refused and the game never hears it; no stage
 * tool sends the robot's device a command, while the same Mod's own drive on the robot's controls still does (a
 * separate path). The owner keeps every action. A Mod made an Operator has their socket dropped and no tools after.
 *
 *   node test/stage-shrimp-quest-mod-tools.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
// The tools under test are server/stage/games.js's, reached through server/realtime.js's socket; require both so the
// runner maps this test to them.
require('../server/stage/games');
require('../server/realtime');

(async () => {
    const t = await boot({ env: { BOT_HEARTBEAT_MS: '60000', BOT_OFFLINE_MISSES: '100' } });
    const alex = t.network.newUser('alex');
    const mona = t.network.newUser('mona');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    const sockets = [];
    try {
        const { robot, pairing } = await t.robot(alex, { name: 'Tank' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);
        // An owner button the owner placed, for an action the game never declared, with a chat word (chat's way in).
        const button = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'button', props: { label: 'Party', action: 'game.owner', name: 'party', chat: 'party' } } });
        assert.strictEqual(button.status, 201, button.text);
        const poll = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'poll', props: { question: 'Feed now?', choices: ['Yes', 'No'] } } });
        assert.strictEqual(poll.status, 201, poll.text);
        const invited = await t.call('POST', `/api/v1/robots/${robot.id}/operators`, { user: alex, body: { subject: mona.subject, role: 'mod' } });
        assert.strictEqual(invited.status, 201, invited.text);

        const p = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${p.json.credential}` } });
        sockets.push(dev);
        await dev.waitFor((m) => m.type === 'config');
        const open = async (user) => {
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(user)}` } });
            sockets.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            return ws;
        };
        const owner = await open(alex);
        const mod = await open(mona);
        let seq = 0;
        const tool = async (ws, action, args = {}) => {
            const id = `o${++seq}`;
            ws.send({ type: 'stage_owner', id, action, args });
            return ws.waitFor((m) => m.type === 'stage_result' && m.id === id);
        };
        const chat = async (user, word) => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, headers: { 'X-OV-Subject': user.subject }, body: { word, name: user.name || 'someone' } });
            assert.strictEqual(r.status, 200, r.text);
            return r.json;
        };

        // The first frame can come before the game's code is loaded: once it plays (a view), the Mod joins again for a fresh one.
        await mod.waitFor((m) => m.type === 'stage_view', 8000);
        const before = mod.messages.length;
        mod.send({ type: 'join', robot_id: robot.id });
        const frame = await mod.waitFor((m) => m.type === 'stage' && m.game && m.game.running && mod.messages.indexOf(m) >= before, 8000);
        // Every call the game's code is handed, from here on.
        const g = t.app.locals.stageGames._games.get(robot.id);
        const handed = [];
        const push = g.calls.push.bind(g.calls);
        g.calls.push = (...c) => { for (const x of c) handed.push(x.call); return push(...c); };
        const ownerCalls = () => handed.filter((c) => c.fn === 'owner').map((c) => c.action);

        await check('the Mod is shown the game\'s declared tools, and the robot\'s controls are not among them', async () => {
            assert.strictEqual(frame.tools, true);
            assert.deepStrictEqual([...new Set(frame.game.tools.map((x) => x.name))], ['food', 'shuffle', 'clear_food']);
        });

        await check('the Mod uses each declared tool and Bot\'s Remove and Reset; the game hears every one', async () => {
            for (const name of ['food', 'shuffle', 'clear_food', 'remove', 'reset']) {
                const r = await tool(mod, name, name === 'remove' ? { player: 'nobody' } : {});
                assert.strictEqual(r.ok, true, `${name}: ${r.error}`);
            }
            assert.deepStrictEqual(ownerCalls(), ['food', 'shuffle', 'clear_food', 'remove', 'reset']);
        });

        await check('a tool named after a robot control, or one the game never declared, is refused: the game never hears it', async () => {
            handed.length = 0;
            for (const name of ['drive', 'stop', 'headlight', 'grow_all']) {
                const r = await tool(mod, name, { throttle: 1, steer: 0 });
                assert.deepStrictEqual([r.ok, r.error], [false, 'That is not one of this game\'s tools.'], name);
            }
            assert.strictEqual((await tool(mod, 'settings', { guests: false })).ok, false, 'the game\'s rules stay the owner\'s');
            assert.deepStrictEqual(ownerCalls(), []);
            await t.wait(400);
            const lines = owner.messages.filter((m) => m.type === 'play_by_play').flatMap((m) => m.entries).map((e) => e.what);
            assert.ok(!lines.some((w) => /uses the game's (drive|stop|headlight|grow_all)/.test(w)), lines.join(' | '));
        });

        await check('an owner button the owner placed works for the Mod, on the socket and from chat, until the owner removes it', async () => {
            handed.length = 0;
            await tool(mod, 'party');
            const said = await chat(mona, 'party');
            assert.deepStrictEqual([said.handled, said.message], [true, 'This game has no tool called party.'], 'handed to the game, which answers in its words');
            assert.deepStrictEqual(ownerCalls(), ['party', 'party']);
            const gone = await t.call('DELETE', `/api/v1/robots/${robot.id}/stage/elements/${button.json.element.id}`, { user: alex });
            assert.strictEqual(gone.status, 204, gone.text);
            handed.length = 0;
            const r = await tool(mod, 'party');
            assert.deepStrictEqual([r.ok, r.error], [false, 'That is not one of this game\'s tools.'], 'taken away at once');
            assert.deepStrictEqual(ownerCalls(), []);
        });

        await check('an owner button is the Mod\'s only as the owner placed it: the same args, never ones the Mod wrote', async () => {
            const b = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'button', props: { label: 'Bonus', action: 'game.owner', name: 'bonus', args: { points: 10 } } } });
            assert.strictEqual(b.status, 201, b.text);
            handed.length = 0;
            await tool(mod, 'bonus', { points: 10 });
            const r = await tool(mod, 'bonus', { points: 1000000, player: 'everyone' });
            assert.deepStrictEqual([r.ok, r.error], [false, 'That is not one of this game\'s tools.']);
            assert.deepStrictEqual(handed.filter((c) => c.fn === 'owner').map((c) => c.args), [{ points: 10 }], 'the game hears only the placed press');
        });

        await check('a button the owner removed stays gone for the Mod when the reload after the removal fails', async () => {
            const b = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'button', props: { label: 'Disco', action: 'game.owner', name: 'disco' } } });
            assert.strictEqual(b.status, 201, b.text);
            handed.length = 0;
            await tool(mod, 'disco');
            assert.deepStrictEqual(ownerCalls(), ['disco']);
            const store = t.app.locals.domain.stage;
            const list = store.list;
            store.list = async () => { store.list = list; throw new Error('the database is down'); };   // only the reload after the delete
            const gone = await t.call('DELETE', `/api/v1/robots/${robot.id}/stage/elements/${b.json.element.id}`, { user: alex });
            store.list = list;
            assert.strictEqual(gone.status, 500, 'the owner is told the reload failed');
            handed.length = 0;
            const r = await tool(mod, 'disco');
            assert.strictEqual(await store.get(robot.id, b.json.element.id), null, 'the delete itself was saved');
            assert.deepStrictEqual([r.ok, r.error], [false, 'That is not one of this game\'s tools.']);
            assert.deepStrictEqual(ownerCalls(), [], 'the game never hears the removed button');
        });

        await check('from chat a Mod\'s !drive is not the stage\'s; the owner keeps every action, the game decides', async () => {
            handed.length = 0;
            assert.deepStrictEqual(await chat(mona, 'drive'), { handled: false });
            await tool(owner, 'grow_all');
            await tool(owner, 'drive');
            assert.deepStrictEqual(ownerCalls(), ['grow_all', 'drive'], 'the owner wrote the game: theirs is handed to it');
        });

        await check('no stage tool reached the robot: the device got no command, and nothing is in the command audit', async () => {
            assert.deepStrictEqual(dev.messages.filter((m) => m.type === 'command'), []);
            const row = await t.db.maybe('SELECT count(*)::int AS n FROM command_audit WHERE robot_id = $1', [robot.id]);
            assert.strictEqual(row.n, 0);
        });

        await check('the Mod\'s own drive goes the robot\'s way, apart from the stage, and reaches the device', async () => {
            handed.length = 0;
            mod.send({ type: 'command', id: 'd1', kind: 'drive', value: { throttle: 0.2, steer: 0 } });
            const c = await dev.waitFor((m) => m.type === 'command' && m.ref === 'd1');
            assert.strictEqual(c.kind, 'drive');
            dev.send({ type: 'ack', id: c.id });
            assert.deepStrictEqual(ownerCalls(), [], 'and the game hears nothing of it');
        });

        await check('a Mod made an Operator loses the tools at once: the open socket is dropped, and joined again it has none', async () => {
            const down = await t.call('POST', `/api/v1/robots/${robot.id}/operators`, { user: alex, body: { subject: mona.subject, role: 'operator' } });
            assert.strictEqual(down.status, 201, down.text);
            assert.notStrictEqual(await mod.waitForClose(5000), null, 'the Mod\'s socket is dropped, so its next press cannot use the old role');
            handed.length = 0;
            const again = await open(mona);
            const seen = await again.waitFor((m) => m.type === 'stage' && m.game, 8000);
            assert.deepStrictEqual([seen.tools, seen.game.tools], [false, undefined], 'no tools are shown to an Operator');
            const r = await tool(again, 'food');
            assert.deepStrictEqual([r.ok, r.error], [false, 'Only the owner and Mods use the game\'s tools.']);
            again.send({ type: 'stage_poll', id: 'p1', element: poll.json.element.id, action: 'close' });
            const pr = await again.waitFor((m) => m.type === 'stage_result' && m.id === 'p1');
            assert.deepStrictEqual([pr.ok, pr.error], [false, 'Only the owner and Mods close or reset a poll.']);
            assert.deepStrictEqual(ownerCalls(), []);
            assert.strictEqual((await tool(owner, 'food')).ok, true, 'the owner still feeds');
        });
    } catch (e) {
        await check('the Shrimp Quest stage, its Mod and its device are set up', () => { throw e; });
    } finally {
        for (const s of sockets) s.close();
        await t.close();
        done();
    }
})();
