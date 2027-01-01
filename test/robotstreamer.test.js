'use strict';
// RobotStreamer buttons (server/robotstreamer; moved from OpenVibe.Live's rs-presses.js): the owner connects with their
// token once (sealed, never shown again), picks one of their robots, maps its buttons; a press on its control socket is
// a command of the robot through Bot's own gate, as an anon with the robot's limits. A fake RobotStreamer answers here:
// nothing reaches robotstreamer.com.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { boot, check, done } = require('./helpers/app');
const { createSeal } = require('../server/robotstreamer/client');
const { createRobotStreamer } = require('../server/robotstreamer');

const TOKEN = 'rs-token-for-the-test-only-0123456789';

/** RobotStreamer as measured 12-28: get_user_settings, robot_page_load and the control socket at /echo. */
async function fakeRobotStreamer() {
    const calls = [];
    const sockets = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const b = JSON.parse(body || '{}');
            calls.push({ path: req.url, body: b });
            const good = b.token === TOKEN;
            let out;
            if (req.url === '/v1/get_user_settings') {
                // A refusal comes in error[] even with status true.
                out = good && b.user_name === 'AlexRS'
                    ? { status: true, error: [], robots: [{ robot_id: '6980', robot_name: 'Tower' }, JSON.stringify({ robot_id: '1837', robot_name: 'Other' })] }
                    : { status: true, error: [{ field: 'token', error: 'not signed in' }] };
            } else if (req.url === '/v1/robot_page_load') {
                out = good ? { status: true, title_data: { owner_id: '42', owner_name: 'alexrs', robot_name: 'Tower' }, control_service: { host: '127.0.0.1', port: server.address().port } }
                    : { error: 'no' };
            } else { res.statusCode = 404; return res.end(); }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(out));
        });
    });
    const wss = new WebSocketServer({ server, path: '/echo' });
    wss.on('connection', (ws) => {
        const s = { ws, first: null };
        sockets.push(s);
        ws.on('message', (raw) => { if (!s.first) s.first = JSON.parse(String(raw)); });
        ws.send('RS_PING');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, calls, sockets,
        close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(); server.closeAllConnections(); server.close(r); }) };
}

(async () => {
    await check('a sealed token opens only for the robot it was sealed for, and only with its key', () => {
        const key = crypto.randomBytes(32).toString('base64');
        const seal = createSeal(key);
        const sealed = seal.seal(TOKEN, 'rob_a');
        assert.ok(!sealed.includes(TOKEN));
        assert.strictEqual(seal.open(sealed, 'rob_a'), TOKEN);
        assert.throws(() => seal.open(sealed, 'rob_b'));
        assert.throws(() => createSeal(crypto.randomBytes(32).toString('base64')).open(sealed, 'rob_a'));
        assert.strictEqual(createSeal(''), null);
    });

    await check('off without a key and in a restore drill: nothing connects', () => {
        const base = { robotstreamer: { key: crypto.randomBytes(32).toString('base64'), api: 'http://127.0.0.1:9' } };
        assert.strictEqual(createRobotStreamer({ config: { robotstreamer: { key: '', api: 'x' } } }).enabled, false);
        assert.strictEqual(createRobotStreamer({ config: { ...base, drill: true } }).enabled, false);
        assert.strictEqual(createRobotStreamer({ config: base }).enabled, true);
    });

    const rs = await fakeRobotStreamer();
    const t = await boot({ env: { BOT_ROBOTSTREAMER_KEY: crypto.randomBytes(32).toString('base64'), BOT_ROBOTSTREAMER_API: rs.url } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const bot = t.app.locals.robotstreamer;
    const poll = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(50); } return null; };
    const { robot } = await t.robot(alex, { name: 'Rover', profile_id: 'sim.rover' });
    assert.ok(await t.app.locals.sim.attach(robot.id));
    await poll(() => t.hub.drivingDeviceOf(robot.id));
    const as = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const form = (user, path, body) => fetch(`${t.base}/robots/${robot.id}/robotstreamer${path}`, { method: 'POST', redirect: 'manual',
        body: new URLSearchParams(body).toString(), headers: { ...as(user), 'Content-Type': 'application/x-www-form-urlencoded' } });

    await check('the owner connects once: a refused token says so, the right one lists their robots and is never shown again', async () => {
        const panel = await (await fetch(`${t.base}/panel/${robot.id}`, { headers: as(alex) })).text();
        assert.ok(panel.includes('id="robotstreamer"') && panel.includes('Connect RobotStreamer') && panel.includes('keeps no name'));
        assert.strictEqual((await form(bob, '', { user: 'AlexRS', token: TOKEN })).status, 403, 'only the owner');
        const bad = await form(alex, '', { user: 'AlexRS', token: 'wrong' });
        assert.strictEqual(bad.status, 422);
        assert.match(await bad.text(), /did not accept this/);
        const ok = await form(alex, '', { user: 'AlexRS', token: TOKEN });
        assert.strictEqual(ok.status, 200);
        const html = await ok.text();
        assert.ok(html.includes('Tower (6980)') && html.includes('Other (1837)') && !html.includes(TOKEN));
        const row = await t.db.maybe('SELECT * FROM robotstreamer_links WHERE robot_id = $1', [robot.id]);
        assert.ok(row && !JSON.stringify(row).includes(TOKEN), 'the token is sealed at rest');
        assert.ok(!(await (await fetch(`${t.base}/panel/${robot.id}`, { headers: as(alex) })).text()).includes(TOKEN));
    });

    await check('picking a robot opens one control socket, as the broadcaster', async () => {
        assert.strictEqual((await form(alex, '/robot', { rs_robot: '555' })).status, 422, 'not a robot of this account');
        assert.strictEqual((await form(alex, '/robot', { rs_robot: '6980' })).status, 303);
        const s = await poll(() => rs.sockets.find((x) => x.first));
        assert.deepStrictEqual(s.first, { type: 'connect', token: TOKEN, robot_id: '6980', owner_id: '42', sub_type: 'connect-broadcasting' });
        assert.strictEqual(rs.sockets.length, 1);
        assert.ok(await poll(async () => (await bot.status(robot.id)).connected));
    });

    await check('buttons map to one step of this robot or a stage key; anything else is refused with its button', async () => {
        const bad = await form(alex, '/buttons', { command: 'jump', line: 'jump 2' });
        assert.strictEqual(bad.status, 422);
        const body = new URLSearchParams();
        for (const [c, l] of [['fwd', 'forward 0.5'], ['halt', 'stop'], ['up', 'key up'], ['honk', 'horn A4 0.2'], ['', '']]) { body.append('command', c); body.append('line', l); }
        const ok = await fetch(`${t.base}/robots/${robot.id}/robotstreamer/buttons`, { method: 'POST', redirect: 'manual', body: body.toString(), headers: { ...as(alex), 'Content-Type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(ok.status, 303);
        assert.deepStrictEqual((await bot.status(robot.id)).link.buttons, { fwd: 'forward 0.5', halt: 'stop', up: 'key up', honk: 'horn A4 0.2' });
    });

    const press = (user, command, extra = {}) => ({ user, user_id: '0', command, key_position: 'down', robot_id: '6980', ...extra });
    await check('a press on the socket drives the robot through the gate as an anon; no name is kept', async () => {
        rs.sockets[0].ws.send(JSON.stringify(press('VisitorBob', 'fwd')));
        const row = await poll(() => t.db.maybe("SELECT * FROM command_audit WHERE robot_id = $1 AND operator_kind = 'rs' AND kind = 'drive'", [robot.id]));
        assert.ok(row, 'the press reached the robot');
        assert.strictEqual(row.role, 'anon');
        assert.match(row.operator_subject, /^rs_[A-Za-z0-9_-]{22}$/);
        assert.ok(!JSON.stringify(await t.db.many('SELECT * FROM command_audit WHERE robot_id = $1', [robot.id])).includes('VisitorBob'));
        assert.strictEqual(await bot.press(robot.id, press('x', 'fwd', { key_position: 'up' })), null, 'only down does something');
        assert.strictEqual(await bot.press(robot.id, press('x', 'nothing-mapped')), null);
        assert.strictEqual(await bot.press(robot.id, press('x', 'fwd', { robot_id: '1837' })), null, 'another robot\'s press');
        assert.strictEqual(await bot.press(robot.id, press('y', 'up')), 'not-stage', 'no game is playing');
    });

    await check('one press in 300 ms a person, ten a second a robot, the newest waiting press wins, a stop always goes', async () => {
        t.clock.offset += 5000;
        assert.strictEqual(await bot.press(robot.id, press('p1', 'fwd')), 'ack');
        assert.strictEqual(await bot.press(robot.id, press('p1', 'fwd')), 'person');
        assert.strictEqual(await bot.press(robot.id, press('p1', 'fwd', { user: 'P1' })), 'person', 'the same name, whatever its case');
        t.clock.offset += 5000;
        const many = await Promise.all(Array.from({ length: 12 }, (_, i) => bot.press(robot.id, press(`crowd${i}`, 'fwd'))));
        assert.strictEqual(many.filter((r) => r === 'robot').length, 2, JSON.stringify(many));
        assert.strictEqual(many[0], 'ack');
        assert.deepStrictEqual(many.slice(1, 9), Array(8).fill('replaced'), 'only the newest waiting press is sent');
        assert.strictEqual(many[9], 'ack');
        assert.strictEqual(await bot.press(robot.id, press('p1', 'halt')), 'ack', 'a stop is not paced');
        assert.strictEqual(await bot.press(robot.id, press('p1', 'halt')), 'ack');
    });

    await check('a dropped socket comes back after a pause; offline closes it; Remove takes the token away', async () => {
        rs.sockets[0].ws.close();
        assert.ok(await poll(() => rs.sockets.length === 2 && rs.sockets[1].first), 'it came back');
        t.app.locals.sim.stopAll();
        await poll(() => !t.hub.drivingDeviceOf(robot.id));
        bot.onOffline(robot.id);
        assert.strictEqual((await bot.status(robot.id)).connected, false);
        assert.strictEqual((await form(alex, '/remove', {})).status, 303);
        assert.strictEqual(await t.db.maybe('SELECT 1 FROM robotstreamer_links WHERE robot_id = $1', [robot.id]), null);
        assert.ok(rs.calls.every((c) => c.path.startsWith('/v1/')), 'only the fake was asked');
    });

    await t.close();
    await rs.close();
    done();
})();
