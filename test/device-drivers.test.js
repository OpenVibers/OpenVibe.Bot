'use strict';
// Plan 265: an owner-approved pairing is not a driver install. A synthetic device pairs with the owner's one-time code and
// then reports its drivers the way OpenVibe Link does (status.drivers [{ name, driver, state }], status.faults); the
// owner's Devices card and GET /robots/:id/devices say whether a driver runs, and an operator never reads the fault text.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BOT_HEARTBEAT_MS: '60000' } });
    const alex = t.network.newUser('alex');     // the owner
    const otto = t.network.newUser('otto');     // an operator
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const card = async (robotId) => {
        const page = await fetch(`${t.base}/panel/${robotId}`, { headers: cookie(alex) }).then((r) => r.text());
        const at = page.indexOf('id="devices"');
        assert.ok(at > 0, 'the owner\'s page has the Devices card');
        return page.slice(at, page.indexOf('</section>', at));
    };
    let beat = 0;
    // A status, then a heartbeat: its ack means the status before it was read.
    async function report(dev, status) {
        dev.send({ type: 'status', firmware: 'openvibe-link-0.70.0', capabilities: {}, ...status });
        const n = ++beat;
        dev.send({ type: 'heartbeat', t: n });
        await dev.waitFor((m) => m.type === 'heartbeat_ack' && m.t === n);
    }

    const { robot, pairing } = await t.robot(alex, { profile_id: 'adeept.adr036' });
    await t.call('POST', `/api/v1/robots/${robot.id}/operators`, { user: alex, body: { subject: otto.subject, role: 'operator' } });
    const p = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code, agent_version: '0.70.0', drivers: [] } });
    assert.strictEqual(p.status, 201, p.text);
    const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${p.json.credential}` } });
    await dev.waitFor((m) => m.type === 'hello');

    await check('paired with no driver running: the card says the robot cannot move and names the installer\'s --driver', async () => {
        await report(dev, { drivers: [], faults: [] });
        const c = await card(robot.id);
        assert.match(c, /Online/);
        assert.match(c, /data-drivers="none"/);
        assert.match(c, /Paired, but no driver runs on it yet, so the robot cannot move/);
        assert.match(c, /--driver adeept</);
        // The status pill beside it reads the same report: it never says "drives" for a device that cannot move.
        assert.doesNotMatch(c, /Online · drives/);
        assert.match(c, /<span class="pill online warn"><span class="dot"><\/span>Online · no driver<\/span>/);
    });

    await check('only the practice driver (dryrun): it answers, and the card says nothing on the robot moves', async () => {
        await report(dev, { drivers: [{ name: 'dryrun', state: 'ready' }], faults: [] });
        const c = await card(robot.id);
        assert.match(c, /data-drivers="practice"/);
        assert.match(c, /Only the practice driver runs/);
        assert.doesNotMatch(c, /Online · drives/);
        assert.match(c, /Online · practice driver only/);
    });

    await check('its driver ready: a chip in plain words and no warning', async () => {
        await report(dev, { drivers: [{ name: 'adeept', driver: 'adeept_adr036', version: '1.2.0', state: 'ready' }], faults: [] });
        const c = await card(robot.id);
        assert.match(c, /data-drivers="running"/);
        assert.match(c, /<li data-state="ready">adeept: Ready<\/li>/);
        assert.doesNotMatch(c, /cannot move|practice driver/);
        assert.match(c, /<span class="pill online"><span class="dot"><\/span>Online · drives<\/span>/);
    });

    await check('a stopped driver and its fault: said plainly, the device\'s own text escaped', async () => {
        await report(dev, { drivers: [{ name: 'adeept', driver: 'adeept_adr036', state: 'stopped' }],
            faults: [{ code: 'hat_missing', driver: 'adeept', message: 'Robot HAT not found <img src=x>' }] });
        const c = await card(robot.id);
        assert.match(c, /data-drivers="stopped"/);
        assert.match(c, /Its drivers have stopped, so the robot cannot move/);
        assert.match(c, /adeept: Robot HAT not found &lt;img src=x&gt;/);
        assert.doesNotMatch(c, /<img src=x>/);
        assert.doesNotMatch(c, /Online · drives/);
        assert.match(c, /Online · drivers stopped/);
    });

    await check('a long fault text is hidden in linear time: one device cannot stall Bot for every page', async () => {
        // A 60 000-letter run with no "://" made the old link pattern retry from every letter (seconds per read).
        const long = 'a'.repeat(60000);
        await report(dev, { drivers: [{ name: 'adeept', state: 'faulted' }], faults: [{ code: 'x', driver: 'adeept', message: long }] });
        let started = Date.now();
        const c = await card(robot.id);
        assert.ok(Date.now() - started < 1500, `the card took ${Date.now() - started} ms`);
        assert.match(c, /adeept: \[hidden\]/);
        started = Date.now();
        const api = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: alex });
        assert.ok(Date.now() - started < 1500, `the API took ${Date.now() - started} ms`);
        assert.strictEqual(api.json.devices[0].driver_report.faults[0].message, '[hidden]');
    });

    await check('a fault that quotes a WHIP URL or a key: neither reaches the card or the API', async () => {
        const key = 'publishkeyfortestsonly0123456789';
        await report(dev, { drivers: [{ name: 'camera', state: 'faulted' }],
            faults: [{ code: 'video_publish', driver: 'camera', message: `POST https://openre.test/whip/${key} failed with ${key}` }] });
        const c = await card(robot.id);
        const api = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: alex });
        for (const text of [c, api.text]) {
            assert.ok(!text.includes(key) && !/whip/i.test(text), 'no key or WHIP URL');
        }
        assert.match(c, /camera: POST \[link\] failed with \[hidden\]/);
    });

    await check('the API: the owner reads the same report, an operator reads the device without it', async () => {
        await report(dev, { drivers: [{ name: 'adeept', driver: 'adeept_adr036', state: 'stopped' }], faults: [{ code: 'hat_missing', driver: 'adeept' }] });
        const mine = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: alex });
        assert.strictEqual(mine.status, 200, mine.text);
        const r = mine.json.devices[0].driver_report;
        assert.ok(r, 'the owner gets driver_report');
        assert.deepStrictEqual(r.drivers.map((d) => [d.name, d.state]), [['adeept', 'stopped']]);
        assert.strictEqual(r.running, false);
        assert.strictEqual(r.faults[0].code, 'hat_missing');
        const op = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: otto });
        assert.strictEqual(op.status, 200, op.text);
        assert.strictEqual(op.json.devices[0].online, true);
        assert.ok(!('driver_report' in op.json.devices[0]), 'an operator never reads the device\'s fault text');
    });

    await check('a device that never lists drivers (the phone, the LOOI app) is claimed nothing about; offline, nothing either', async () => {
        await report(dev, { drivers: undefined, faults: [] });
        assert.doesNotMatch(await card(robot.id), /device-drivers/);
        await report(dev, { drivers: [] });
        const closed = new Promise((resolve) => dev.ws.on('close', resolve));
        dev.close();
        await closed;
        await t.wait(100);
        const c = await card(robot.id);
        assert.doesNotMatch(c, /Online now|Online · drives/, 'the device is offline');
        assert.doesNotMatch(c, /device-drivers/, 'no stale report once it is gone');
        const api = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: alex });
        assert.strictEqual(api.json.devices[0].driver_report, null);
    });

    await t.close();
    await done();
})();
