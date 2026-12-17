'use strict';
/**
 * Out-of-order robot broadcasts (Task R1, 12-16): a broadcast reads the robot and its profile before it sends
 * robot_state to watchers or tells the stage game the new ctx.robot. If an older frame's read finishes after a newer
 * frame's broadcast, the older snapshot must not land last and overwrite the newer values. This test holds the first
 * frame's exact snapshot reads, lets the second frame's broadcast finish, then releases the first: watcher and stage keep the
 * newer frame.
 *
 *   node test/robot-broadcast-order.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const GAME = `module.exports = {
    meta: { name: 'Compass probe' },
    view(world, ctx) {
        const c = ctx.robot && ctx.robot.sensors && ctx.robot.sensors.compass;
        return { hud: { compass: c && typeof c.heading === 'number' ? c.heading : -1 } };
    },
};`;

(async () => {
    const t = await boot({ env: { BOT_HEARTBEAT_MS: '600000', BOT_OFFLINE_MISSES: '100' } });
    const alex = t.network.newUser('alex');
    const socks = [];
    const open = async (p, headers = {}) => { const s = await t.ws(p, { headers }); socks.push(s); return s; };
    const originalGet = t.domain.robots.get;
    let releaseOlder = () => {};
    try {
        const { robot, pairing } = await t.robot(alex, { name: 'Ordering probe', profile_id: 'looi' });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', name: 'Compass probe', code: GAME } })).status, 201);
        const deviceCall = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await open('/device', { Authorization: `Bearer ${deviceCall.json.credential}` });
        const { device_id: deviceId } = await dev.waitFor((m) => m.type === 'hello');
        await dev.waitFor((m) => m.type === 'config');
        const owner = await open('/control', { Authorization: `Bearer ${t.network.signUser(alex)}` });
        owner.send({ type: 'join', robot_id: robot.id });
        await owner.waitFor((m) => m.type === 'joined');
        await owner.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
        const watch = await open('/watch', { 'X-Forwarded-For': '10.4.0.3' });
        watch.send({ type: 'join', robot_id: robot.id });
        await watch.waitFor((m) => m.type === 'joined');
        await watch.waitFor((m) => m.type === 'stage');   // watch's own stage attach read is done before the frames

        // robotStateContext captures telemetry immediately before calling this read. Hold the
        // exact older snapshot(s), not the first unrelated profile query (the owner and watcher
        // can query concurrently and PostgreSQL may complete those calls in either order).
        const held = [];
        const older = new Promise((resolve) => { releaseOlder = resolve; });
        t.domain.robots.get = function (id, ...args) {
            const heading = t.hub.deviceState(deviceId).telemetry?.sensors?.compass?.heading;
            if (id !== robot.id || heading !== 10) return originalGet.call(this, id, ...args);
            const result = older.then(() => originalGet.call(this, id, ...args));
            held.push(result);
            return result;
        };

        const waitFor = async (fn, label, ms = 8000) => {
            const end = Date.now() + ms;
            let last;
            while (Date.now() < end) {
                last = fn();
                if (last) return last;
                await t.wait(25);
            }
            throw new Error(`${label}: ${JSON.stringify(last)}`);
        };
        const watcherCompass = () => {
            for (let i = watch.messages.length - 1; i >= 0; i--) {
                const m = watch.messages[i];
                if (m.type === 'robot_state' && m.state && m.state.telemetry && m.state.telemetry.sensors && m.state.telemetry.sensors.compass) return m.state.telemetry.sensors.compass.heading;
            }
            return null;
        };
        const stageCompass = () => {
            for (let i = owner.messages.length - 1; i >= 0; i--) {
                const m = owner.messages[i];
                if (m.type === 'stage_view' && m.view && m.view.hud && typeof m.view.hud.compass === 'number') return m.view.hud.compass;
            }
            return null;
        };

        await check('delayed older snapshot reads never land after the newer frame (watcher and stage stay on the newer frame)', async () => {
            dev.send({ type: 'telemetry', battery: 0.72, events: [{ kind: 'old' }], sensors: { compass: { heading: 10 } } });
            await waitFor(() => held.length >= 2, 'older snapshot is held for watcher/stage and owner');
            assert.notStrictEqual(watcherCompass(), 10, 'watcher is waiting for the held older snapshot');
            // The newer frame's broadcast runs while all older snapshot reads are still held.
            dev.send({ type: 'telemetry', battery: 0.72, events: [{ kind: 'new' }], sensors: { compass: { heading: 90 } } });
            await waitFor(() => watcherCompass() === 90, 'watcher got the newer frame');
            await waitFor(() => stageCompass() === 90, 'stage got the newer frame');
            // Now release the older read: its snapshot (heading 10) is stale and must be skipped.
            releaseOlder();
            await Promise.all(held);
            await t.wait(500);
            assert.strictEqual(watcherCompass(), 90, 'watcher still ends on the newer frame after the older read finishes');
            assert.strictEqual(stageCompass(), 90, 'stage still ends on the newer frame after the older read finishes');
            const staleWatch = watch.messages.filter((m) => m.type === 'robot_state' && m.state && m.state.telemetry && m.state.telemetry.sensors && m.state.telemetry.sensors.compass && m.state.telemetry.sensors.compass.heading === 10);
            assert.strictEqual(staleWatch.length, 0, 'the older snapshot was never sent to the watcher');
        });
    } finally {
        releaseOlder();
        t.domain.robots.get = originalGet;
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
