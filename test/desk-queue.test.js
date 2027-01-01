'use strict';
// An official machine that lends desks only through an OpenVibe exit (ov-th-van-1): desks beside its jobs, from its own
// max_desks less a whole desk per job Bot holds there; a fair queue, one place per person, shown in /desk-hosts and in the
// busy answer; and BOT_EXIT_DESK_SESSION_MS, past which the desk is stopped and the lease ends as DELETE ends it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { loadConfig } = require('../server/config');

(async () => {
    const LIMIT = 600000;
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '30000', BOT_DESKS_THROUGH_EXIT: 'on', BOT_EXIT_DESK_SESSION_MS: String(LIMIT) } });
    const alex = t.network.newUser('alex');   // owns the machine, kept "only for my jobs"
    const [bob, carol, dave] = ['bob', 'carol', 'dave'].map((n) => t.network.newUser(n));
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    // max_desks 1 is two browser desks (a browser desk counts as half).
    const DESK = { level: 'trusted', window_manager: 'openbox', input: true, screen: true, named: true, max_desks: 1, kinds: ['browser'], profiles: false, isolation: 'sandbox' };

    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'ov-th-van-1' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const machine = (await c.waitFor((x) => x.type === 'hello')).device_id;
    const config = await c.waitFor((x) => x.type === 'config');
    const stopped = [];
    const started = [];
    c.ws.on('message', (raw) => {
        let x; try { x = JSON.parse(raw.toString()); } catch { return; }
        if (x.type !== 'command') return;
        if (x.kind === 'desk' && x.value.action === 'stop') stopped.push(x.value.desk);
        else if (x.kind === 'desk') started.push(x.value.desk);
        c.send(frame('ack', { id: x.id, data: x.kind === 'desk' ? { running: x.value.action !== 'stop', kind: 'browser', width: 1280, height: 800 } : { format: 'jpeg', width: 1280, height: 800, content_b64: '/9j/' } }));
    });
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
    c.ws.on('close', () => clearInterval(beat));
    c.send(frame('status', { capabilities: { computer: { desk: DESK } }, drivers: [], faults: [] }));
    c.send(frame('telemetry', { sensors: { computer_level: 'trusted', computer_desks: 0 } }));
    await poll(() => JSON.stringify((t.hub.computerOf(machine) || {}).desk) === JSON.stringify(DESK));
    await t.domain.machines.setSharedDesks(machine, true);
    await t.domain.machines.setOfficial(machine, true, alex.subject);

    const asRun = (who) => ({ token: t.network.signService({ sub: 'svc:run', cap: ['bot.desk.session'] }), headers: { 'X-OV-Subject': who.subject } });
    const host = async (who) => (await t.call('GET', '/api/v1/desk-hosts', asRun(who))).json.hosts.find((h) => h.machine_id === machine);
    const sessions = { bob: 'ses_01JD2C3D4E5F6G7H8J9K0MQB01', carol: 'ses_01JD2C3D4E5F6G7H8J9K0MQC01', dave: 'ses_01JD2C3D4E5F6G7H8J9K0MQD01' };
    const names = new Map([[bob, 'bob'], [carol, 'carol'], [dave, 'dave']]);
    const lease = (who) => {
        const name = names.get(who);
        const s = sessions[name];
        t.network.setDeskPlan(s, { session_id: s, machine, desk: `desk-q-${name}`, exit_only: true, mode: 'link', exit: true, device_name: 'OpenVibe exit', routes: [] });
        return t.call('POST', `/api/v1/machines/${machine}/desk-leases`, { ...asRun(who), body: { session: s, desk: `desk-q-${name}`, kind: 'browser' } });
    };
    const busy = (r, place, waiting) => assert.deepStrictEqual([r.status, r.json.code, r.json.queue], [409, 'bot.machine_busy', { place, waiting }], r.text);
    const age = (name) => t.db.query('UPDATE desk_leases SET created_at = $2 WHERE device_id = $1 AND desk = $3', [machine, new Date(Date.now() - LIMIT - 1000).toISOString(), `desk-q-${name}`]);
    const job = 'job_01J8Z3V9Q6N1X2Y3Z4A5B6CQ01';

    await check('the time limit and the queue are off by default', async () => {
        assert.strictEqual(loadConfig({}).deskHosts.exitSessionMs, 0);
    });

    await check('desks beside other work: a job on the machine takes a whole desk\'s room', async () => {
        const before = await host(bob);
        assert.deepStrictEqual([before.exit_only, before.free, before.queue, before.session_ms], [true, 2, { place: null, waiting: 0 }, LIMIT]);
        await t.db.query(`INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, created_at, updated_at)
            VALUES ($1, $2, 'prj_x', $3, 'self', 'linux', '{}'::jsonb, 'running', $4, $4)`, [job, machine, `user:${alex.subject}`, Date.now()]);
        const h = await host(bob);
        assert.deepStrictEqual([h.used, h.free], [2, 0]);
    });

    await check('a fair queue: one place each, kept in order, shown in the busy answer and in /desk-hosts', async () => {
        busy(await lease(bob), 1, 1);
        busy(await lease(carol), 2, 2);
        busy(await lease(bob), 1, 2);   // asking again keeps the place
        assert.deepStrictEqual((await host(carol)).queue, { place: 2, waiting: 2 });
        await t.db.query("UPDATE run_jobs SET state = 'succeeded', exit_reason = 'exited', exit_code = 0 WHERE id = $1", [job]);
        // Two browser desks free now; one is held for bob, who is ahead, so dave (not in line) waits behind carol.
        assert.strictEqual((await host(dave)).free, 0);
        busy(await lease(dave), 3, 3);
        const rc = await lease(carol);
        assert.strictEqual(rc.status, 201, rc.text);
        assert.ok(Date.parse(rc.headers.get('ov-desk-ends-at')) > Date.now(), 'the answer says when the desk ends');
        assert.strictEqual((await lease(bob)).status, 201);
        busy(await lease(dave), 1, 1);
    });

    await check('past BOT_EXIT_DESK_SESSION_MS the desk is stopped and the lease ends; its next use says so', async () => {
        await age('carol');
        const r = await t.call('POST', `/api/v1/machines/${machine}/desk-leases/desk-q-carol/commands`, { ...asRun(carol), body: { kind: 'screen', value: {} } });
        assert.deepStrictEqual([r.status, r.json.code], [404, 'bot.lease_time_up'], r.text);
        assert.ok(stopped.includes('desk-q-carol'));
        assert.strictEqual(await t.domain.deskLeases.get(machine, 'desk-q-carol'), null);
        // bob's time is up too: the next look at the machine ends it, and dave, first in line, gets the room.
        await age('bob');
        assert.deepStrictEqual(await host(dave).then((h) => [h.free, h.queue]), [2, { place: 1, waiting: 1 }]);
        assert.ok(stopped.includes('desk-q-bob'));
        assert.strictEqual((await lease(dave)).status, 201);
        assert.deepStrictEqual((await host(dave)).queue, { place: null, waiting: 0 });
        await age('dave');
        // Its machine lends no desks to others by now: the lease past its time can still be stopped, by its own person only.
        await t.domain.machines.setSharedDesks(machine, false);
        assert.strictEqual((await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-q-dave`, asRun(carol))).status, 404, 'only by its own person');
        const stop = await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-q-dave`, asRun(dave));
        assert.deepStrictEqual([stop.status, stop.json.ended, stop.json.stopped], [200, true, true], stop.text);
        assert.ok(stopped.includes('desk-q-dave'), 'the machine is told to stop it');
        assert.strictEqual(await t.domain.deskLeases.get(machine, 'desk-q-dave'), null);
        await t.domain.machines.setSharedDesks(machine, true);
    });

    await check('two people asking for the last desk at once: one gets it, the other a place in line', async () => {
        assert.strictEqual((await lease(carol)).status, 201);
        const both = await Promise.all([lease(bob), lease(dave)]);
        assert.deepStrictEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.text).join('\n'));
        busy(both.find((r) => r.status === 409), 1, 1);
        for (const [who, name] of [[bob, 'bob'], [carol, 'carol'], [dave, 'dave']]) await t.call('DELETE', `/api/v1/machines/${machine}/desk-leases/desk-q-${name}`, asRun(who));
        await t.db.query('DELETE FROM desk_queue');
    });

    await check('job-starts-before-lock: a job written after the room was read, before the lease locks the machine, still holds a whole desk', async () => {
        assert.deepStrictEqual([(await host(bob)).free, await t.domain.deskLeases.cost(machine)], [2, 0]);
        // The job is written and committed between the route's look at the room and the lease's lock (one desk: max_desks 1).
        const create = t.domain.deskLeases.create;
        t.domain.deskLeases.create = async (args) => {
            t.domain.deskLeases.create = create;
            await t.db.query(`INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, created_at, updated_at)
                VALUES ($1, $2, 'prj_x', $3, 'self', 'linux', '{}'::jsonb, 'running', $4, $4)`, ['job_01J8Z3V9Q6N1X2Y3Z4A5B6CQ03', machine, `user:${alex.subject}`, Date.now()]);
            return create(args);
        };
        const before = started.length;
        try {
            busy(await lease(bob), 1, 1);
        } finally { t.domain.deskLeases.create = create; }
        assert.strictEqual(started.length, before, 'no desk is started');
        assert.strictEqual(await t.domain.deskLeases.get(machine, 'desk-q-bob'), null);
        await t.db.query("UPDATE run_jobs SET state = 'succeeded', exit_reason = 'exited', exit_code = 0 WHERE id = $1", ['job_01J8Z3V9Q6N1X2Y3Z4A5B6CQ03']);
        await t.db.query('DELETE FROM desk_queue');
    });

    await check('a community machine keeps the old room: no queue, no time limit, jobs not counted', async () => {
        await t.domain.machines.setOfficial(machine, false, alex.subject);
        await t.db.query(`INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, created_at, updated_at)
            VALUES ($1, $2, 'prj_x', $3, 'self', 'linux', '{}'::jsonb, 'running', $4, $4)`, ['job_01J8Z3V9Q6N1X2Y3Z4A5B6CQ02', machine, `user:${alex.subject}`, Date.now()]);
        const h = await host(bob);
        assert.deepStrictEqual([h.free, h.queue, h.session_ms], [2, undefined, undefined]);
        const r = await lease(bob);
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.headers.get('ov-desk-ends-at'), null);
    });

    c.close();
    await done(t);
})();
