'use strict';
// Whose jobs may use a machine's internet connection (server/machine-network.js): its owner's choice, `owner` (only their
// own jobs get a network there; the default) or `everyone` (a data-centre machine). Checked at every hand-out: Run's send
// over HTTP, the resend when a machine reconnects and another person's desk lease. A job that asks for no network still
// runs there; a service's job never runs on a person's machine at all.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { networkFor, REFUSED } = require('../server/machine-network');

(async () => {
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '30000' } });
    const alex = t.network.newUser('alex');   // owns the machines
    const bob = t.network.newUser('bob');     // another person
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const WORKER = { capabilities: ['worker:code'], runtime_classes: ['code'], max_jobs: 2, serve_others: true, egress: 'public' };
    const DESK = { level: 'trusted', window_manager: 'openbox', input: true, screen: true, named: true, max_desks: 2, kinds: ['browser'], profiles: false, isolation: 'sandbox' };

    /** A machine of alex's; connect() opens (again) its Link's socket, which reports `capabilities` and acks desks. */
    async function machine(capabilities) {
        const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'at home' });
        const m = { principal };
        m.connect = async () => {
            const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
            m.deviceId = (await c.waitFor((x) => x.type === 'hello')).device_id;
            const config = await c.waitFor((x) => x.type === 'config');
            c.send(frame('status', { capabilities, drivers: [], faults: [] }));
            c.send(frame('telemetry', { sensors: { computer_level: 'trusted', computer_desks: 0 } }));
            c.ws.on('message', (raw) => {
                let x; try { x = JSON.parse(raw.toString()); } catch { return; }
                if (x.type !== 'command') return;
                if (x.kind === 'desk') c.send(frame('ack', { id: x.id, data: { running: x.value.action !== 'stop', kind: 'browser', width: 1280, height: 800 } }));
                else c.send(frame('ack', { id: x.id, data: { format: 'jpeg', width: 1280, height: 800, content_b64: '/9j/' } }));
            });
            const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
            c.ws.on('close', () => clearInterval(beat));
            await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [m.deviceId]); return d && Object.keys(d.capabilities || {}).length; });
            if (capabilities.computer) await poll(() => t.hub.computerOf(m.deviceId) !== null);
            m.c = c;
            return c;
        };
        await m.connect();
        return m;
    }
    const worker = await machine({ worker: WORKER });
    const desks = await machine({ computer: { desk: DESK } });
    await t.domain.machines.setSharedJobs(worker.deviceId, true);
    await t.domain.machines.setSharedDesks(desks.deviceId, true);

    const project = `prj_${ids.ulid()}`;
    const job = (net) => ({ id: `job_${ids.ulid()}`, class: 'code', artifact: { name: 'openvibe-codes', version: '1.0.0' }, args: {}, ttl_ms: 60000,
        limits: { wall_ms: 30000, cpu_ms: 30000, mem_bytes: 268435456 }, ...(net ? { net } : {}) });
    /** Run's send (POST /api/v1/jobs) of `j` for `subject` to the worker. */
    const send = (j, subject) => t.call('POST', '/api/v1/jobs', { sub: 'svc:run', cap: ['bot.job.dispatch'], body: { node_id: worker.deviceId, job: j, project_id: project, subject } });
    const setFor = (user, id, value) => t.call('POST', `/api/v1/machines/${id}/network-for`, { user, body: { network_for: value } });
    const card = async (id) => (await t.call('GET', '/api/v1/machines', { user: alex })).json.machines.find((m) => m.id === id);

    await check('a machine at home is "only for your own jobs" with nothing set; a rented one is for everybody\'s', async () => {
        assert.strictEqual((await t.db.maybe('SELECT network_for FROM devices WHERE id = $1', [worker.deviceId])).network_for, null, 'nobody set anything');
        assert.strictEqual((await card(worker.deviceId)).network_for, 'owner');
        assert.strictEqual((await card(desks.deviceId)).network_for, 'owner');
        assert.strictEqual(networkFor({ network_for: null, official_by: 'svc:run' }), 'everyone', 'a rental that joined before the column');
        assert.strictEqual(networkFor({ network_for: null, official_by: alex.subject }), 'owner', 'marked official by the owner: still at home');
    });

    await check('only the machine\'s owner switches it, to owner or everyone', async () => {
        assert.strictEqual((await setFor(bob, worker.deviceId, 'everyone')).status, 404, 'not his machine');
        const bad = await setFor(alex, worker.deviceId, 'friends');
        assert.deepStrictEqual([bad.status, bad.json.code], [422, 'bot.invalid_input']);
        const on = await setFor(alex, worker.deviceId, 'everyone');
        assert.strictEqual(on.status, 200, on.text);
        assert.strictEqual(on.json.machine.network_for, 'everyone');
        assert.strictEqual((await setFor(alex, worker.deviceId, 'owner')).json.machine.network_for, 'owner');
    });

    await check('"only for your own jobs": another person\'s job that needs the network is refused; one that needs none runs', async () => {
        for (const net of ['public', 'openvibe-only']) {
            const r = await send(job(net), `user:${bob.subject}`);
            assert.deepStrictEqual([r.status, r.json.code, r.json.detail], [403, 'bot.network_owner_only', REFUSED], r.text);
        }
        for (const net of [null, 'deny', 'none']) {
            const j = job(net);
            const r = await send(j, `user:${bob.subject}`);
            assert.deepStrictEqual([r.status, r.json.sent], [201, true], r.text);
            const f = await worker.c.waitFor((m) => m.type === 'job' && m.job.id === j.id);
            assert.strictEqual(f.job.net, net || undefined, 'the network stays off: the Link runs it with none');
        }
        const own = job('public');
        const mine = await send(own, `user:${alex.subject}`);
        assert.deepStrictEqual([mine.status, mine.json.sent], [201, true], 'the owner\'s own job has the network');
        const svc = await send(job('public'), 'service:checks');
        assert.deepStrictEqual([svc.status, svc.json.code], [403, 'bot.not_owner'], 'a service\'s job never runs on a person\'s machine');
    });

    await check('"for everybody\'s jobs": another person\'s job has the network too', async () => {
        await setFor(alex, worker.deviceId, 'everyone');
        const j = job('public');
        const r = await send(j, `user:${bob.subject}`);
        assert.deepStrictEqual([r.status, r.json.sent], [201, true], r.text);
        assert.strictEqual((await worker.c.waitFor((m) => m.type === 'job' && m.job.id === j.id)).job.net, 'public');
    });

    await check('switched back while a job waits for its machine: it is not handed out when the machine returns', async () => {
        worker.c.close();
        await poll(() => !t.hub.isOnline(worker.deviceId));
        const waiting = job('public');
        const quiet = job(null);
        assert.strictEqual((await send(waiting, `user:${bob.subject}`)).json.sent, false, 'offline: it waits in Bot');
        assert.strictEqual((await send(quiet, `user:${bob.subject}`)).json.sent, false);
        await setFor(alex, worker.deviceId, 'owner');
        const c = await worker.connect();
        await c.waitFor((m) => m.type === 'job' && m.job.id === quiet.id);
        const row = await poll(() => t.db.maybe("SELECT state, fault_code, fault_detail FROM run_jobs WHERE id = $1 AND state = 'failed'", [waiting.id]));
        assert.deepStrictEqual([row && row.fault_code, row && row.fault_detail], ['bot.network_owner_only', REFUSED]);
        assert.ok(!c.messages.some((m) => m.type === 'job' && m.job.id === waiting.id), 'never sent');
    });

    await check('a desk browses: another person\'s desk only on a machine for everybody\'s jobs', async () => {
        const asRun = (subject) => ({ token: t.network.signService({ sub: 'svc:run', cap: ['bot.desk.session'] }), headers: { 'X-OV-Subject': subject } });
        const hosts = async (subject) => (await t.call('GET', '/api/v1/desk-hosts', asRun(subject))).json.hosts.map((h) => h.machine_id);
        const lease = (session, desk) => t.call('POST', `/api/v1/machines/${desks.deviceId}/desk-leases`, { ...asRun(bob.subject), body: { session, desk, kind: 'browser' } });
        assert.deepStrictEqual(await hosts(bob.subject), [], 'lent, but its connection is its owner\'s');
        assert.strictEqual((await lease('ses_01JD2C3D4E5F6G7H8J9K0MNP01', 'desk-n01')).status, 404);
        await t.domain.machines.setAgentComputer(desks.deviceId, true);
        assert.deepStrictEqual(await hosts(alex.subject), [desks.deviceId], 'the owner\'s own desks stay');
        await setFor(alex, desks.deviceId, 'everyone');
        assert.deepStrictEqual(await hosts(bob.subject), [desks.deviceId]);
        const r = await lease('ses_01JD2C3D4E5F6G7H8J9K0MNP02', 'desk-n02');
        assert.strictEqual(r.status, 201, r.text);
        await setFor(alex, desks.deviceId, 'owner');
        const cmd = await t.call('POST', `/api/v1/machines/${desks.deviceId}/desk-leases/desk-n02/commands`, { ...asRun(bob.subject), body: { kind: 'screen', value: {} } });
        assert.strictEqual(cmd.status, 404, 'switched back: the live lease is gone on its next use');
        await t.db.exec('DELETE FROM desk_leases WHERE device_id = $1', [desks.deviceId]);
    });

    await done(t);
})();
