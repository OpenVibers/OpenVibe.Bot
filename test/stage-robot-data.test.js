'use strict';
// Stage robot data (Task P, 12-16): elements resolve robot.<path> from the public state first, then declared
// sensors and the rest of telemetry; games get a frozen ctx.robot snapshot; the robot's accepted drive/head input
// is display-only and anonymous; LOOI's new sensor readouts are declared and filtered. No hardware: a fake device.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/app');
const { loadProfiles } = require('../server/profiles');
const { loadGame, robotContext } = require('../server/stage/local-game');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// The game code probes ctx.robot: values it sees, that it is frozen, and that it has no identity or command surface.
const PROBE_GAME = `module.exports = {
  view(world, ctx) {
    const r = ctx.robot || {};
    let changed = false;
    try { r.online = 99; } catch (e) { /* frozen */ }
    if (r.online === 99) changed = true;
    const b = r.drive && r.drive.y;
    try { if (r.drive) r.drive.y = 99; } catch (e) {}
    if (r.drive && r.drive.y !== b) changed = true;
    const armed = r.ready && r.ready.armed;
    try { if (r.ready) r.ready.armed = !armed; } catch (e) {}
    if (r.ready && r.ready.armed !== armed) changed = true;
    const heading = r.sensors && r.sensors.compass && r.sensors.compass.heading;
    try { if (r.sensors && r.sensors.compass) r.sensors.compass.heading = 999; } catch (e) {}
    if (r.sensors && r.sensors.compass && r.sensors.compass.heading !== heading) changed = true;
    const keys = ['online', 'latency_ms', 'battery', 'battery_percent', 'ready', 'sensors', 'drive', 'head'];
    return { hud: {
      robotKeys: Object.keys(r).length === keys.length && keys.every((k) => k in r) ? 1 : 0,
      noMethods: Object.values(r).every((v) => typeof v !== 'function') ? 1 : 0,
      online: r.online ? 1 : 0,
      latency: r.latency_ms == null ? -1 : r.latency_ms,
      battery: r.battery == null ? -1 : r.battery,
      batteryPct: r.battery_percent == null ? -1 : r.battery_percent,
      readyLink: r.ready && r.ready.link ? r.ready.link : '',
      readyYaw: r.ready && r.ready.yaw_from_center != null ? r.ready.yaw_from_center : -999,
      compass: r.sensors && r.sensors.compass && r.sensors.compass.heading != null ? r.sensors.compass.heading : -1,
      secret: r.sensors && r.sensors.secret !== undefined ? 1 : 0,
      driveX: r.drive ? r.drive.x : -9, driveY: r.drive ? r.drive.y : -9,
      driveLeft: r.drive ? r.drive.left : -9, driveRight: r.drive ? r.drive.right : -9,
      driveAt: r.drive && r.drive.at != null ? 1 : 0,
      driveKeys: r.drive ? Object.keys(r.drive).sort().join(',') : '',
      headValue: r.head ? r.head.value : -9,
      headAt: r.head && r.head.at != null ? 1 : 0,
      headKeys: r.head ? Object.keys(r.head).sort().join(',') : '',
      frozen: changed ? 0 : 1,
    } };
  }
};`;

(async () => {
    await check('robot.<path> resolves top-level state first, then declared sensors, then the rest of telemetry', () => {
        const src = read('public/stage-view.js');
        const start = src.indexOf('    function valueOf(name) {');
        const end = src.indexOf('    const fill = (text)', start);
        assert.ok(start > 0 && end > start, 'valueOf is the one binding resolver');
        const ctx = { sprites: new Map(), hud: {}, you: null, polls: {}, frame: null, pollValue: () => '', robotState: null };
        vm.createContext(ctx);
        vm.runInContext(`${src.slice(start, end)}\nthis.valueOf = valueOf;`, ctx);
        const state = {
            online: true, latency_ms: 42, battery: 0.72, battery_percent: 72,
            ready: { reported: true, why: null, armed: true, stop: false, remote: true, link: 'up', settings: { speed_stage: 48 }, yaw_from_center: -12.3, yaw_center_set: true, orientation: 'portrait' },
            drive: { x: 0.2, y: 0.4, left: 0.6, right: 0.2, at: 1700000000000 },
            head: { value: 0.5, at: 1700000000001 },
            telemetry: {
                sensors: {
                    compass: { heading: 212 },
                    gyro: { x: 1, y: 2, z: 3 },
                    tilt: { pitch: 4, roll: 5 },
                    p7_battery: { pct: 72, at: '2026-12-16T00:00:00.000Z', unverified: false },
                    rssi: -54,
                },
                battery: { percent: 72 },
            },
        };
        ctx.robotState = state;
        const v = (name) => ctx.valueOf(name);
        // Top-level public state, even while telemetry has sensors.
        assert.deepStrictEqual([v('robot.online'), v('robot.latency_ms'), v('robot.battery'), v('robot.battery_percent')], [true, 42, 0.72, 72]);
        assert.deepStrictEqual([v('robot.ready.why'), v('robot.ready.armed'), v('robot.ready.link'), v('robot.ready.yaw_from_center'), v('robot.ready.settings.speed_stage')],
            ['', true, 'up', -12.3, 48], 'every ready.* field resolves; a null leaf is empty');
        assert.deepStrictEqual([v('robot.drive.x'), v('robot.drive.y'), v('robot.drive.left'), v('robot.drive.right'), v('robot.drive.at')], [0.2, 0.4, 0.6, 0.2, 1700000000000]);
        assert.deepStrictEqual([v('robot.head.value'), v('robot.head.at')], [0.5, 1700000000001]);
        // Declared sensors by capability key, through sensors or telemetry.
        assert.deepStrictEqual([v('robot.compass.heading'), v('robot.sensors.compass.heading'), v('robot.gyro.x'), v('robot.sensors.gyro.z')], [212, 212, 1, 3]);
        assert.deepStrictEqual([v('robot.tilt.pitch'), v('robot.sensors.tilt.roll'), v('robot.rssi'), v('robot.sensors.rssi')], [4, 5, -54, -54]);
        assert.strictEqual(v('robot.sensors.p7_battery.at'), '2026-12-16T00:00:00.000Z');
        assert.strictEqual(v('robot.sensors.p7_battery.unverified'), false, 'false stays false, never empty');
        // The rest of telemetry when the top-level path is not a leaf (battery is a fraction).
        assert.strictEqual(v('robot.battery.percent'), 72);
        assert.strictEqual(v('robot.telemetry.battery.percent'), 72);
        assert.strictEqual(v('robot.ready'), '', 'an object path is not printed');
        assert.strictEqual(v('robot.missing.path'), '');
        ctx.robotState = null;
        assert.strictEqual(v('robot.online'), '', 'no state, no value');
    });

    await check('the LOOI profile declares compass, gyro, tilt and signal readouts, and the filter hides undeclared sensors', async () => {
        const looi = loadProfiles().get('looi');
        for (const c of ['sensor.compass', 'sensor.gyro', 'sensor.tilt', 'sensor.signal']) assert.ok(looi.capabilities.includes(c), `LOOI declares ${c}`);
        for (const cap of ['sensor.compass', 'sensor.gyro', 'sensor.tilt', 'sensor.signal']) {
            const w = looi.widgets.find((x) => x.type === 'telemetry' && x.capability === cap);
            assert.ok(w && w.label, `LOOI has a telemetry widget for ${cap}`);
        }
        assert.ok(!/sensors\s*:\s*\{/.test(read('server/profiles/looi.json')), 'the profile invents no sensor values');

        const t = await boot();
        const alex = t.network.newUser('alex');
        const socks = [];
        try {
            const { robot, pairing } = await t.robot(alex, { profile_id: 'looi' });
            await t.domain.robots.setEmbedPublic(robot.id, true);
            const p = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
            const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${p.json.credential}` } });
            socks.push(dev);
            await dev.waitFor((m) => m.type === 'hello');
            await dev.waitFor((m) => m.type === 'config');
            const w = await t.ws('/watch', { headers: { 'X-Forwarded-For': '10.4.0.1' } });
            socks.push(w);
            w.send({ type: 'join', robot_id: robot.id });
            const joined = await w.waitFor((m) => m.type === 'joined');
            assert.deepStrictEqual(joined.state.drive, { x: 0, y: 0, left: 0, right: 0, at: null }, 'watchers get a zeroed drive from the start');
            assert.deepStrictEqual(joined.state.head, { value: 0, at: null }, 'and a centred head');
            dev.send({ type: 'telemetry', battery: 0.72, events: [{ kind: 'probe' }], sensors: {
                compass: { heading: 212 }, gyro: { x: 1, y: 2, z: 3 }, tilt: { pitch: 4, roll: 5 }, rssi: -54,
                p7_battery: { pct: 72, at: '2026-12-16T00:00:00.000Z', unverified: false }, secret: 7,
            } });
            const s = await w.waitFor((m) => m.type === 'robot_state' && m.state.telemetry && m.state.telemetry.sensors && m.state.telemetry.sensors.compass);
            assert.deepStrictEqual(Object.keys(s.state.telemetry.sensors).sort(), ['compass', 'gyro', 'p7_battery', 'rssi', 'tilt'], 'declared readouts and p7_battery only; secret is hidden');
            assert.strictEqual(s.state.telemetry.sensors.secret, undefined);
            assert.strictEqual(s.state.battery_percent, 72);
        } finally {
            for (const s of socks) { try { s.close(); } catch { /* */ } }
            await t.close();
        }
    });

    await check('local-game.js gives a frozen ctx.robot too (default offline or passed public state)', () => {
        const code = `module.exports = {
            tick(world, dt, ctx) {
                world.online = ctx.robot.online;
                world.y = ctx.robot.drive.y;
                let changed = false;
                try { ctx.robot.online = 99; } catch (e) {}
                if (ctx.robot.online === 99) changed = true;
                try { ctx.robot.drive.y = 42; } catch (e) {}
                if (ctx.robot.drive.y !== 0 && ctx.robot.drive.y !== 0.4) changed = true;
                world.changed = changed;
                world.frozen = Object.isFrozen(ctx.robot) && Object.isFrozen(ctx.robot.drive);
            },
            view(world) { return { hud: { y: world.y, frozen: world.frozen ? 1 : 0 } }; },
        };`;
        const g = loadGame(code);
        const w = {};
        g.tick(w, 0.1, { now: 1, random: () => 0.5, settings: {}, options: {} });
        assert.deepStrictEqual([w.online, w.y, w.changed, w.frozen], [false, 0, false, true], 'no robot given: the frozen offline default');
        const ctx = { now: 2, random: () => 0.5, settings: {}, options: {}, robot: { online: true, latency_ms: 12, battery: 0.72, battery_percent: 72, ready: { armed: true }, sensors: { compass: { heading: 10 } }, drive: { x: 0.1, y: 0.4, left: 0.5, right: 0.3, at: 123 }, head: { value: 0.2, at: 124 } } };
        g.tick(w, 0.1, ctx);
        assert.deepStrictEqual([w.online, w.y, w.changed, w.frozen], [true, 0.4, false, true], 'the caller\'s robot is cloned and frozen');
        assert.strictEqual(ctx.robot.drive.y, 0.4, 'and the caller\'s own object is untouched');
        const r = robotContext({ online: true, battery: 0.72, sensors: { compass: { heading: 1 } }, drive: { x: 0, y: 0.2, left: 0.1, right: -0.1, at: 5 }, head: { value: 0.5, at: 6 } });
        assert.strictEqual(r.battery_percent, 72);
        assert.ok(Object.isFrozen(r) && Object.isFrozen(r.sensors.compass) && Object.isFrozen(r.drive) && Object.isFrozen(r.head));
    });

    const t = await boot({ env: { BOT_HEARTBEAT_MS: '60000', BOT_OFFLINE_MISSES: '100' } });
    const alex = t.network.newUser('alex');
    const socks = [];
    const open = async (p, headers = {}) => { const s = await t.ws(p, { headers }); socks.push(s); return s; };
    try {
        const { robot, pairing } = await t.robot(alex, { profile_id: 'looi' });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        const deviceCall = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await open('/device', { Authorization: `Bearer ${deviceCall.json.credential}` });
        await dev.waitFor((m) => m.type === 'hello');
        await dev.waitFor((m) => m.type === 'config');
        assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', name: 'Cockpit probes', code: PROBE_GAME } })).status, 201);
        const owner = await open('/control', { Authorization: `Bearer ${t.network.signUser(alex)}` });
        owner.send({ type: 'join', robot_id: robot.id });
        await owner.waitFor((m) => m.type === 'joined');
        await owner.waitFor((m) => m.type === 'stage' && m.game && m.game.running);

        const lastHud = () => {
            for (let i = owner.messages.length - 1; i >= 0; i--) {
                const m = owner.messages[i];
                if (m.type === 'stage_view' && m.view && m.view.hud) return m.view.hud;
            }
            return null;
        };
        const waitHud = async (pred, label, ms = 6000) => {
            const end = Date.now() + ms; let last = null;
            while (Date.now() < end) {
                last = lastHud();
                if (last && pred(last)) return last;
                await t.wait(40);
            }
            throw new Error(`${label}: last hud ${JSON.stringify(last)}`);
        };
        const watch = await open('/watch', { 'X-Forwarded-For': '10.4.0.2' });
        watch.send({ type: 'join', robot_id: robot.id });
        await watch.waitFor((m) => m.type === 'joined');
        // Frames from the device are handled as they arrive, and a broadcast's profile read can finish out of order
        // on PostgreSQL: a status broadcast landing after a telemetry one would overwrite the game's view with the
        // frame that was read first. Send one frame at a time and wait for the watcher's robot_state carrying it
        // (the same broadcast that calls stage.robotChanged) before sending the next.
        const waitWatchState = async (from, pred, label) => {
            const end = Date.now() + 8000;
            while (Date.now() < end) {
                for (const m of watch.messages.slice(from)) {
                    if (m.type === 'robot_state' && m.state && pred(m.state)) return m.state;
                }
                await t.wait(30);
            }
            throw new Error(`${label}: watcher got no matching robot_state`);
        };

        await check('a game reads the public robot state frozen (top-level, readiness, declared sensors, no undeclared sensor)', async () => {
            const statusUp = { type: 'status', firmware: 'looi-test', estop_latched: false, capabilities: { drive: { type: 'differential', axes: ['throttle', 'steer'] }, looi_bridge: { operators_allowed: true, mode: 'DRIVE_AND_HEAD', speed_stage: '24', armed: true, link: 'up', yaw_limit: 90, yaw_from_center: -12.34, yaw_center_set: true } } };
            let mark = watch.messages.length;
            dev.send({ type: 'heartbeat', t: 1, rtt_ms: 12 });
            dev.send(statusUp);
            await waitWatchState(mark, (s) => s.ready && s.ready.armed === true && s.ready.link === 'up' && s.ready.yaw_from_center === -12.3, 'status');
            mark = watch.messages.length;
            dev.send({ type: 'telemetry', battery: 72, events: [{ kind: 'probe' }], sensors: {
                compass: { heading: 212 }, gyro: { x: 1, y: 2, z: 3 }, tilt: { pitch: 4, roll: 5 }, rssi: -54,
                p7_battery: { pct: 72, at: '2026-12-16T00:00:00.000Z', unverified: false }, secret: 7,
            } });
            await waitWatchState(mark, (s) => s.battery === 0.72 && s.telemetry && s.telemetry.sensors && s.telemetry.sensors.compass && s.telemetry.sensors.compass.heading === 212, 'telemetry');
            const hud = await waitHud((h) => h.online === 1 && h.battery === 0.72 && h.compass === 212 && h.readyLink === 'up', 'game reads robot');
            assert.deepStrictEqual([hud.latency, hud.batteryPct, hud.readyYaw], [12, 72, -12.3]);
            assert.deepStrictEqual([hud.secret, hud.frozen], [0, 1], 'undeclared sensor hidden; ctx.robot is frozen');
            assert.deepStrictEqual([hud.robotKeys, hud.noMethods], [1, 1], 'ctx.robot has the public fields only and no commands');
            const fresh = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex });
            assert.strictEqual(fresh.status, 200);
            // The state refresh reaches the game when the robot's report changes.
            const statusRefresh = { type: 'status', firmware: 'looi-test', estop_latched: false, capabilities: { drive: { type: 'differential', axes: ['throttle', 'steer'] }, looi_bridge: { operators_allowed: true, mode: 'DRIVE_AND_HEAD', speed_stage: '24', armed: true, link: 'up', yaw_limit: 90, yaw_from_center: 5.5, yaw_center_set: true } } };
            mark = watch.messages.length;
            dev.send(statusRefresh);
            await waitWatchState(mark, (s) => s.ready && s.ready.yaw_from_center === 5.5, 'status refresh');
            mark = watch.messages.length;
            dev.send({ type: 'telemetry', battery: 72, events: [{ kind: 'probe2' }], sensors: { compass: { heading: 100 } } });
            await waitWatchState(mark, (s) => s.telemetry && s.telemetry.sensors && s.telemetry.sensors.compass && s.telemetry.sensors.compass.heading === 100, 'telemetry refresh');
            await waitHud((h) => h.readyYaw === 5.5 && h.compass === 100, 'robot state refresh');
        });

        const driveCmd = async (id, throttle, steer) => {
            owner.send({ type: 'command', id, kind: 'drive', value: { throttle, steer } });
            const c = await dev.waitFor((m) => m.type === 'command' && m.ref === id);
            assert.ok(c, `device got ${id}`);
            dev.send({ type: 'ack', id: c.id });
            await owner.waitFor((m) => m.type === 'command_result' && m.id === id);
        };

        await check('drive reaches ctx.robot and elements for 500 ms, then zeroes, with no identity, at most 20 updates a second', async () => {
            await driveCmd('d1', 0.4, 0.2);
            const moving = await waitHud((h) => h.driveY === 0.4 && h.driveX === 0.2, 'drive reaches the game');
            assert.deepStrictEqual([moving.driveLeft, moving.driveRight, moving.driveAt], [0.6, 0.2, 1]);
            assert.strictEqual(moving.driveKeys, 'at,left,right,x,y', 'drive carries only axes and at');
            // The watcher's public state has the same anonymous drive.
            const ws = await watch.waitFor((m) => m.type === 'robot_state' && m.state.drive && m.state.drive.y === 0.4);
            assert.strictEqual(Object.keys(ws.state.drive).sort().join(','), 'at,left,right,x,y');
            assert.ok(!JSON.stringify(ws.state.drive).includes(alex.subject), 'no person in drive');
            const zeroed = await waitHud((h) => h.driveY === 0 && h.driveX === 0 && h.driveLeft === 0 && h.driveRight === 0 && h.driveAt === 0, 'drive zeroed after 500 ms');
            assert.strictEqual(zeroed.driveKeys, 'at,left,right,x,y');

            // A burst faster than 20/s is coalesced to at most 20 robot_state updates a second for the watcher.
            const before = watch.messages.length;
            const t0 = Date.now();
            let id = 0;
            for (let i = 0; i < 25; i++) {
                owner.send({ type: 'command', id: `burst-${++id}`, kind: 'drive', value: { throttle: 0.3, steer: i % 2 ? 0.1 : -0.1 } });
                await t.wait(30);
            }
            await t.wait(120);
            const during = watch.messages.slice(before).filter((m) => m.type === 'robot_state' && m.state.drive);
            assert.ok(during.length > 0, 'drive updates reach the watcher');
            assert.ok(during.length <= 20, `${during.length} drive updates in ${Date.now() - t0} ms is at most 20 a second`);
            assert.ok(during.length < 25, 'the burst was coalesced');
        });

        await check('head reaches ctx.robot and elements and stays where it was put; no identity', async () => {
            owner.send({ type: 'command', id: 'h1', kind: 'actuator', value: { name: 'head', value: 0.5 } });
            const c = await dev.waitFor((m) => m.type === 'command' && m.ref === 'h1');
            assert.ok(c, 'device got the head command');
            dev.send({ type: 'ack', id: c.id });
            await owner.waitFor((m) => m.type === 'command_result' && m.id === 'h1');
            const moved = await waitHud((h) => h.headValue === 0.5 && h.headAt === 1, 'head reaches the game');
            assert.strictEqual(moved.headKeys, 'at,value');
            const ws = await watch.waitFor((m) => m.type === 'robot_state' && m.state.head && m.state.head.value === 0.5);
            assert.strictEqual(Object.keys(ws.state.head).sort().join(','), 'at,value');
            assert.ok(!JSON.stringify(ws.state.head).includes(alex.subject));
            await t.wait(650);
            const still = lastHud();
            assert.deepStrictEqual([still.headValue, still.headAt], [0.5, 1], 'the head keeps its last value after 500 ms');
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
