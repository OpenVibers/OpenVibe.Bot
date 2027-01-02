'use strict';
// Desks through an OpenVibe exit (BOT_DESKS_THROUGH_EXIT, server/machine-network.js throughExit). A machine whose owner
// keeps its internet connection for their own jobs lends another person a desk only while Network's plan for that desk's
// session goes out through an OpenVibe exit: asked at the lease, at its repeat and at every use, for that session,
// machine and desk alone. Without such a plan it is refused with the machine's sentence; stopping the desk always works.
// A whole desktop goes there only where the Link says its sandbox reaches nothing but that plan (desk.desktop_egress).
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { REFUSED, throughExit } = require('../server/machine-network');

(async () => {
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '30000', BOT_DESKS_THROUGH_EXIT: 'on' } });
    const alex = t.network.newUser('alex');   // owns the machine, kept "only for my jobs"
    const bob = t.network.newUser('bob');     // another person, through Run
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const DESK = { level: 'trusted', window_manager: 'openbox', input: true, screen: true, named: true, max_desks: 4, kinds: ['browser', 'desktop'], profiles: false, isolation: 'sandbox' };

    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'at home' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const machine = (await c.waitFor((x) => x.type === 'hello')).device_id;
    const config = await c.waitFor((x) => x.type === 'config');
    const started = [];
    c.ws.on('message', (raw) => {
        let x; try { x = JSON.parse(raw.toString()); } catch { return; }
        if (x.type !== 'command') return;
        if (x.kind === 'desk' && x.value.action === 'start') started.push(x.value.desk);
        c.send(frame('ack', { id: x.id, data: x.kind === 'desk' ? { running: x.value.action !== 'stop', kind: x.value.kind || 'browser', width: 1280, height: 800 } : { format: 'jpeg', width: 1280, height: 800, content_b64: '/9j/' } }));
    });
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
    c.ws.on('close', () => clearInterval(beat));
    const describe = async (desk) => {
        c.send(frame('status', { capabilities: { computer: { desk } }, drivers: [], faults: [] }));
        c.send(frame('telemetry', { sensors: { computer_level: 'trusted', computer_desks: 0 } }));
        await poll(() => JSON.stringify((t.hub.computerOf(machine) || {}).desk) === JSON.stringify(desk));
    };
    await describe(DESK);
    await t.domain.machines.setSharedDesks(machine, true);
    await t.domain.machines.setSharedDesktops(machine, true);

    const asRun = (subject) => ({ token: t.network.signService({ sub: 'svc:run', cap: ['bot.desk.session'] }), headers: { 'X-OV-Subject': subject } });
    const hosts = async (kind) => (await t.call('GET', `/api/v1/desk-hosts?kind=${kind}`, asRun(bob.subject))).json.hosts;
    const lease = (session, desk, kind = 'browser') => t.call('POST', `/api/v1/machines/${machine}/desk-leases`, { ...asRun(bob.subject), body: { session, desk, kind } });
    const command = (desk) => t.call('POST', `/api/v1/machines/${machine}/desk-leases/${desk}/commands`, { ...asRun(bob.subject), body: { kind: 'screen', value: {} } });
    const exitPlan = (session, desk, extra = {}) => ({ session_id: session, machine, desk, exit_only: true, mode: 'link', exit: true, device_name: 'OpenVibe exit', routes: [], ...extra });
    const refused = (r) => assert.deepStrictEqual([r.status, r.json.code, r.json.detail], [403, 'bot.network_owner_only', REFUSED], r.text);
    const deskOffer = async () => (await t.app.locals.offers.build()).find((o) => o.offer_id === `desk:${machine}`);

    await check('kept for its owner: listed for others as exit-only, browsers only while the Link does not confine a desktop', async () => {
        const browser = await hosts('browser');
        assert.deepStrictEqual(browser.map((h) => [h.machine_id, h.exit_only, h.kinds]), [[machine, true, ['browser']]]);
        assert.deepStrictEqual(await hosts('desktop'), [], 'a desktop there could go out through the home\'s line');
        const d = await lease('ses_01JD2C3D4E5F6G7H8J9K0MNP10', 'desk-x10', 'desktop');
        assert.deepStrictEqual([d.status, d.json.code], [409, 'bot.kind_unavailable'], d.text);
        const offer = await deskOffer();
        assert.deepStrictEqual([offer.capabilities, offer.network_for], [['worker:browser', 'desk:exit-only'], 'owner']);
        assert.ok(validate('platform.resource-offer@1', offer).valid, 'the offer matches the contract');
    });

    await check('no plan through an exit: the lease is refused with the machine\'s sentence and no desk starts', async () => {
        const s = 'ses_01JD2C3D4E5F6G7H8J9K0MNP11';
        refused(await lease(s, 'desk-x11'));   // Network knows no plan (404)
        const bad = [
            { mode: 'direct', exit: undefined, exit_only: false },   // the host's own line
            { mode: 'wait', exit: undefined },                          // waiting for an exit
            { exit: false, device_name: 'My computer' },               // the person's own machine, not an exit
            { routes: [{ site: 'example.com', via: 'home', mode: 'direct' }] },   // one site would go direct
            { session_id: 'ses_01JD2C3D4E5F6G7H8J9K0MNP99' },        // another session's plan
            { desk: 'desk-other' },                                     // another desk's
        ];
        for (const b of bad) {
            t.network.setDeskPlan(s, exitPlan(s, 'desk-x11', b));
            refused(await lease(s, 'desk-x11'));
        }
        t.network.setDeskPlan(s, 503);
        refused(await lease(s, 'desk-x11'));
        assert.deepStrictEqual(started, []);
        assert.strictEqual((await t.db.maybe('SELECT count(*)::int AS n FROM desk_leases WHERE device_id = $1', [machine])).n, 0);
        assert.deepStrictEqual(t.network.deskPlanCalls.at(-1), { session: s, machine, desk: 'desk-x11' }, 'asked for this session, machine and desk');
    });

    await check('through an exit: leased, asked again at the repeat and at every use, gone when the plan leaves the exit', async () => {
        const s = 'ses_01JD2C3D4E5F6G7H8J9K0MNP12';
        t.network.setDeskPlan(s, exitPlan(s, 'desk-x12', { routes: [{ site: 'bank.example', via: 'home', mode: 'wait' }] }));
        const r = await lease(s, 'desk-x12');
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual(started, ['desk-x12']);
        const asked = () => t.network.deskPlanCalls.filter((x) => x.session === s).length;
        let before = asked();
        assert.strictEqual((await lease(s, 'desk-x12')).status, 200, 'the same lease again');
        assert.strictEqual(asked(), before + 1, 'the repeat asks Network again');
        before = asked();
        assert.strictEqual((await command('desk-x12')).status, 200);
        assert.strictEqual((await t.call('GET', `/api/v1/machines/${machine}/desk-leases/desk-x12`, asRun(bob.subject))).status, 200);
        assert.strictEqual(asked(), before + 2, 'every use asks Network');
        t.network.setDeskPlan(s, exitPlan(s, 'desk-x12', { mode: 'wait', exit: undefined }));
        refused(await command('desk-x12'));
        const stop = await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-x12`, asRun(bob.subject));
        assert.deepStrictEqual([stop.status, stop.json.ended], [200, true], 'stopping always works');
    });

    await check('a desktop where the Link confines it to the desk\'s plan', async () => {
        await describe({ ...DESK, desktop_egress: 'plan' });
        assert.deepStrictEqual((await hosts('desktop')).map((h) => [h.machine_id, h.exit_only]), [[machine, true]]);
        assert.deepStrictEqual((await deskOffer()).capabilities, ['worker:browser', 'worker:desktop', 'desk:exit-only']);
        const s = 'ses_01JD2C3D4E5F6G7H8J9K0MNP13';
        refused(await lease(s, 'desk-x13', 'desktop'));
        t.network.setDeskPlan(s, exitPlan(s, 'desk-x13'));
        const r = await lease(s, 'desk-x13', 'desktop');
        assert.deepStrictEqual([r.status, r.json.kind], [201, 'desktop'], r.text);
        // The machine lends no desktops any more: nobody gets a new one, and the one that runs can still be stopped.
        await describe({ ...DESK });
        const other = t.network.newUser('not-hers');
        assert.strictEqual((await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-x13`, asRun(other.subject))).status, 404, 'only by its own person');
        const ended = await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-x13`, asRun(bob.subject));
        assert.deepStrictEqual([ended.status, ended.json.ended], [200, true], ended.text);
        assert.strictEqual((await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-x13`, asRun(bob.subject))).status, 404, 'its lease is gone');
    });

    await check('a machine for everybody\'s jobs asks Network nothing, as before', async () => {
        await t.call('POST', `/api/v1/machines/${machine}/network-for`, { user: alex, body: { network_for: 'everyone' } });
        const before = t.network.deskPlanCalls.length;
        const h = await hosts('browser');
        assert.deepStrictEqual(h.map((x) => [x.machine_id, x.exit_only]), [[machine, undefined]]);
        const r = await lease('ses_01JD2C3D4E5F6G7H8J9K0MNP14', 'desk-x14');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(t.network.deskPlanCalls.length, before);
        assert.ok(!(await deskOffer()).capabilities.includes('desk:exit-only'));
    });

    await check('the plan check itself: only a well-formed exit plan of the same desk passes', async () => {
        const at = { session: 's', machine: 'm', desk: 'd' };
        const good = { session_id: 's', machine: 'm', desk: 'd', exit_only: true, mode: 'link', exit: true };
        assert.strictEqual(throughExit(good, at), true);
        for (const p of [null, 'x', { ...good, exit: 'true' }, { ...good, routes: 'none' }, { ...good, routes: [null] }, { ...good, machine: 'n' }]) {
            assert.strictEqual(throughExit(p, at), false, JSON.stringify(p));
        }
    });

    c.close();
    await done(t);
})();
