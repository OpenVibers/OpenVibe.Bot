'use strict';
// A robot's look range (12-09; the owner, on the Adeept: "the tilt servo is still jerking over and over as it tries to
// look into a spot"): the part of pan and tilt the head can really reach. Bot clamps every pan and tilt command into it,
// so the device is never sent a spot past the head's mechanical stop; the owner sets it on the robot's page; the panel's
// look pad ends there; Full range clears it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const lookRange = require('../server/look-range');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const owner = (user) => t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(user)}` } });

    await check('pan and tilt are clamped into the look range on their way to the device', async () => {
        const { robot, pairing } = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum', limits: { look: { tilt: [0.2, 1] } } });
        const p = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${p.json.credential}` } });
        await dev.waitFor((m) => m.type === 'hello');
        const beat = setInterval(() => { try { dev.send({ type: 'heartbeat', t: Date.now() }); } catch { /* closing */ } }, 100);
        const a = await owner(alex);
        try {
            a.send({ type: 'join', robot_id: robot.id });
            await a.waitFor((m) => m.type === 'joined');
            a.send({ type: 'command', id: 't1', kind: 'actuator', value: { name: 'tilt', value: -1 } });
            const c1 = await dev.waitFor((m) => m.type === 'command' && m.ref === 't1', 3000);
            assert.deepStrictEqual(c1.value, { name: 'tilt', value: 0.2 }, 'all the way down is the lowest spot the head reaches');
            dev.send({ type: 'ack', id: c1.id });
            a.send({ type: 'command', id: 't2', kind: 'actuator', value: { name: 'tilt', value: 0.6 } });
            const c2 = await dev.waitFor((m) => m.type === 'command' && m.ref === 't2', 3000);
            assert.deepStrictEqual(c2.value, { name: 'tilt', value: 0.6 }, 'a spot inside the range goes as it is');
            dev.send({ type: 'ack', id: c2.id });
            a.send({ type: 'command', id: 'p1', kind: 'actuator', value: { name: 'pan', value: -1 } });
            const c3 = await dev.waitFor((m) => m.type === 'command' && m.ref === 'p1', 3000);
            assert.deepStrictEqual(c3.value, { name: 'pan', value: -1 }, 'an axis with no range set keeps its own');
            dev.send({ type: 'ack', id: c3.id });
        } finally { clearInterval(beat); a.close(); dev.close(); }
    });

    await check('the owner sets it on the robot\'s page; Full range clears it; bad values are refused', async () => {
        const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
        const getPage = async () => (await fetch(`${t.base}/panel/${robot.id}`, { headers: cookie(alex) })).text();
        const form = (body) => fetch(`${t.base}/robots/${robot.id}/look-range`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body).toString(),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...cookie(alex) } });
        const { robot } = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum' });
        const page = await getPage();
        assert.match(page, /id="look-range"/, 'the owner sees the Look range card');
        assert.match(page, /name="tilt_min"[^>]*value="-1"/, 'the full range until one is set');
        const saved = await form({ tilt_min: '0.2', tilt_max: '1', pan_min: '-1', pan_max: '1' });
        assert.strictEqual(saved.status, 303, await saved.text());
        assert.deepStrictEqual(lookRange.of(await t.domain.robots.get(robot.id)), { tilt: [0.2, 1], pan: [-1, 1] });
        const after = await getPage();
        assert.match(after, /data-look-stick="[^"]*0\.2/, 'the look pad ends at the range');
        const bad = await form({ tilt_min: '0.9', tilt_max: '0.5', pan_min: '-1', pan_max: '1' });
        assert.strictEqual(bad.status, 422, 'a range upside down is refused');
        const reset = await form({ reset: '1' });
        assert.strictEqual(reset.status, 303);
        assert.strictEqual(lookRange.of(await t.domain.robots.get(robot.id)), null, 'Full range clears it');
    });

    await done(t);
})().catch((e) => { console.error(e); process.exit(1); });
