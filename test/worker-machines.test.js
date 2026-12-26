'use strict';
// A person's own machine that runs their jobs (plan T14/T16, contracts 0.161.0): a Network pairing with ref
// `worker:<owner>` binds a machine that serves no robot and keeps its owner; Bot reports every machine with a job
// worker to Network as a user-owned offer naming its owner (up while connected, down once it goes); a job reaches a
// machine only for its owner; /machines lists the person's machines, adds one with a one-time `--worker` command and
// removes one.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const reports = [];
    const reporter = { report: async (offers) => { reports.push(offers); return { source: 'bot', offers: offers.length, marked_down: 0 }; } };
    // This test covers ownership and machine UI, not missed-heartbeat expiry. Leave enough
    // grace for page rendering on a busy test host; explicit socket closes still go offline.
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '30000' }, appOpts: { offerReporter: reporter } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const { dispatch } = require('../server/jobs/dispatch');
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(50); } return null; };
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const offers = t.app.locals.offers;

    /** A Network-paired machine for `ref`, connected, advertising `classes` (none: no job worker). */
    async function machine(owner, ref, classes = ['code']) {
        const principal = t.network.addNode({ owner: owner.subject, ref, name: 'desk-pc' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        if (classes.length) {
            c.send(frame('status', { capabilities: { worker: { capabilities: classes.map((x) => `worker:${x}`), runtime_classes: classes, max_jobs: 2 } } }));
            await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [deviceId]); return d && d.capabilities.worker; });
        }
        // Beat like a real Link while the socket is open: the later checks take longer than two missed heartbeats.
        const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, 100);
        c.ws.on('close', () => clearInterval(beat));
        return { principal, c, deviceId };
    }

    let mine;
    await check('a worker pairing binds a machine with no robot, owned by whoever paired it', async () => {
        mine = await machine(alex, `worker:${alex.subject}`);
        const row = await t.db.maybe('SELECT * FROM devices WHERE id = $1', [mine.deviceId]);
        assert.deepStrictEqual([row.robot_ids, row.owner_subject, row.kind], [[], alex.subject, 'server']);
        assert.strictEqual(await t.domain.devices.ownerOf(row), alex.subject);
        // Someone else's worker ref with this owner is refused: the ref must name the pairing's own owner.
        const stray = t.network.addNode({ owner: alex.subject, ref: `worker:${bob.subject}` });
        const bound = await t.call('POST', '/api/v1/devices/bind', { token: t.network.signNode(stray), body: {} });
        assert.strictEqual(bound.status, 403, bound.text);
        assert.strictEqual(bound.json.code, 'bot.link_not_bound');
    });

    await check('its worker offer is user-owned and names its owner: up while connected, down once it goes', async () => {
        const built = await offers.build();
        const offer = built.find((o) => o.node_id === mine.deviceId);
        assert.ok(offer, JSON.stringify(built));
        assert.deepStrictEqual([offer.kind, offer.trust, offer.owner, offer.capabilities, offer.health.status],
            ['node', 'user-owned', alex.subject, ['worker:code'], 'up']);
        assert.deepStrictEqual(offer.capacity, { workers: { code: 2 } }, 'the offer carries free worker slots from Link max_jobs');
        // A robot's machine with a job worker is its robot owner's; a machine with no worker offers nothing.
        const { robot } = await t.robot(bob);
        const robots = await machine(bob, robot.id, ['function']);
        const quiet = await machine(bob, `worker:${bob.subject}`, []);
        const again = await offers.build();
        assert.strictEqual(again.find((o) => o.node_id === robots.deviceId).owner, bob.subject);
        assert.strictEqual(again.find((o) => o.node_id === quiet.deviceId), undefined);
        quiet.c.close();
        robots.c.close();
        // Reported whole, as Network's resource registry takes it.
        await offers.publish();
        assert.deepStrictEqual(reports.at(-1).map((o) => o.offer_id).sort(), again.map((o) => o.offer_id).sort());
    });

    await check('a machine runs only its owner’s jobs', async () => {
        const job = (over = {}) => ({ id: `job_${ids.ulid()}`, class: 'code', artifact: { name: 'openvibe-codes', version: '0.3.0' }, args: {}, ttl_ms: 60000, limits: { wall_ms: 30000, cpu_ms: 30000, mem_bytes: 268435456 }, ...over });
        const project = `prj_${ids.ulid()}`;
        const send = (subject) => dispatch(t.db, mine.deviceId, job(), { link: t.hub, project, subject });
        const ok = await send(`user:${alex.subject}`);
        assert.strictEqual(ok.sent, true);
        assert.deepStrictEqual((await offers.build()).find((o) => o.node_id === mine.deviceId).capacity, { workers: { code: 1 } }, 'an active job reduces the reported free slots');
        // A machine that restarts mid-job never says the job ended. Past its wall limit it holds no slot, and it ends
        // (2026-12-23: fourteen such jobs left the shared node "full", and no Linux job ran anywhere for three days).
        const free = async () => (await offers.build()).find((o) => o.node_id === mine.deviceId).capacity.workers.code;
        const store = require('../server/jobs/store');
        const id = ok.job ? ok.job.id : (await t.db.maybe('SELECT id FROM run_jobs WHERE node_id = $1', [mine.deviceId])).id;
        const wall = Number((await store.get(t.db, id)).job.limits.wall_ms);
        const running = async (startedMs) => { await t.db.exec("UPDATE run_jobs SET state = 'running', started_ms = $2 WHERE id = $1", [id, startedMs]); };
        await running(Date.now() - wall);
        assert.strictEqual(await free(), 1, 'a job at its limit still holds its slot: its machine is ending it');
        assert.strictEqual(await store.endLost(t.db, Date.now()), 0);
        await running(Date.now() - wall - 11 * 60_000);
        assert.strictEqual(await free(), 2, 'a lost job holds no slot');
        assert.strictEqual(await store.endLost(t.db, Date.now()), 1);
        const lost = await store.get(t.db, id);
        assert.deepStrictEqual([lost.state, lost.fault_code, lost.finished_at != null], ['failed', 'bot.job_lost', true]);
        for (const subject of [`user:${bob.subject}`, null, 'service:watch', alex.subject]) {
            await assert.rejects(send(subject), (e) => e.status === 403 && e.code === 'bot.not_owner', String(subject));
        }
    });

    await check('/machines answers 301 to Link signed in or not; the machine stays in the API and revokes through the hub', async () => {
        for (const headers of [{}, cookie(alex)]) {
            const r = await fetch(`${t.base}/machines`, { redirect: 'manual', headers });
            assert.strictEqual(r.status, 301, 'Link owns the hub now');
            assert.strictEqual(r.headers.get('location'), 'https://openvibe.link/machines');
        }
        const sub = await fetch(`${t.base}/machines/${mine.deviceId}/screen`, { redirect: 'manual', headers: cookie(alex) });
        assert.deepStrictEqual([sub.status, sub.headers.get('location')], [301, 'https://openvibe.link/machines'], 'every sub-path too');
        const list = await t.call('GET', '/api/v1/machines', { user: alex });
        assert.deepStrictEqual(list.json.machines.map((m) => m.id), [mine.deviceId]);
        const removed = await t.call('POST', `/api/v1/machines/${mine.deviceId}/revoke`, {
            sub: 'svc:network', cap: ['bot.machine.manage'], headers: { 'X-OV-Subject': alex.subject }, body: {},
        });
        assert.strictEqual(removed.status, 200, removed.text);
        assert.ok((await t.db.maybe('SELECT revoked_at FROM devices WHERE id = $1', [mine.deviceId])).revoked_at);
        assert.ok(t.network.revokes.includes(mine.principal));
        assert.strictEqual((await offers.build()).find((o) => o.node_id === mine.deviceId), undefined, 'a removed machine offers nothing');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
