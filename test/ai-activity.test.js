'use strict';
// AI at work producer (plan-ai-activity-1217, Bot): a succeeded job on a machine that serves other
// people's work is one anonymous ai.activity count in the outbox (agent_work, minutes lent, actor
// null — Bot cannot verify Network's consent switches). The owner's own-work machine, failed exits
// and resends emit nothing.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const SUBJECT = `user:${alex.subject}`;
    const { dispatch } = require('../server/jobs/dispatch');

    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const newJob = () => ({
        id: `job_${ids.ulid()}`, class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
        ttl_ms: 60000, limits: { wall_ms: 300000, cpu_ms: 30000, mem_bytes: 268435456 },
    });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const activity = async () => (await t.db.query("SELECT envelope FROM bot_event_outbox WHERE envelope->>'event_type' = 'ai.activity' ORDER BY id")).rows.map((r) => r.envelope);

    async function poll(fn, ms = 20000) {
        const end = Date.now() + ms;
        for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('poll timed out'); await new Promise((r) => setTimeout(r, 25)); }
    }

    /** A connected Link advertising the function class; `n.lend()` turns its machine into a shared one. */
    async function node() {
        const { robot } = await t.robot(alex);
        const principal = t.network.addNode({ owner: alex.subject, ref: robot.id });
        const n = { principal, c: null, deviceId: null };
        n.c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        n.deviceId = (await n.c.waitFor((m) => m.type === 'hello')).device_id;
        await n.c.waitFor((m) => m.type === 'config');
        n.say = (type, fields) => n.c.send(frame(type, fields));
        n.say('status', { capabilities: { worker: { capabilities: ['worker:function'], runtime_classes: ['function'] } } });
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.capabilities.worker; });
        n.lend = async () => {
            await t.db.query('UPDATE devices SET shared_jobs = true WHERE id = $1', [n.deviceId]);
            n.say('status', { capabilities: { worker: { capabilities: ['worker:function'], runtime_classes: ['function'], serve_others: true } } });
            await poll(async () => { const d = await t.db.maybe('SELECT shared_jobs, capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.shared_jobs && d.capabilities.worker.serve_others === true; });
        };
        n.exit = async (id, fields) => {
            const before = n.c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length;
            n.say('job_exit', { id, code: null, result: null, ...fields });
            await n.c.waitFor(() => n.c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length > before);
        };
        n.running = async (startedMs) => {
            const job = newJob();
            await dispatch(t.db, n.deviceId, job, { link: t.hub, project: PROJECT, subject: SUBJECT });
            await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
            n.say('ack', { id: job.id });
            n.say('job_started', { id: job.id, started_ms: startedMs });
            await poll(async () => (await row(job.id)).state === 'running');
            return job;
        };
        return n;
    }

    const S = 1790935350000;
    const n = await node();

    await check('own-work machine: a succeeded job emits no ai.activity', async () => {
        const job = await n.running(S);
        await n.exit(job.id, { reason: 'exited', code: 0, usage: { started_ms: S, wall_ms: 30000, cpu_ms: 1000 } });
        assert.strictEqual((await row(job.id)).state, 'succeeded');
        assert.strictEqual((await activity()).length, 0);
    });

    await check('shared machine: a succeeded job is one anonymous agent_work count; resends and failures add none', async () => {
        await n.lend();
        const job = await n.running(S);
        await n.exit(job.id, { reason: 'exited', code: 0, usage: { started_ms: S, wall_ms: 90000, cpu_ms: 1000 } });
        const rows = await activity();
        assert.strictEqual(rows.length, 1, JSON.stringify(rows));
        const env = rows[0];
        // Bot itself, never the job: Events answers anything else 403 events.activity_metadata, and 160 counts were lost to it (12-26).
        assert.deepStrictEqual([env.actor, env.subject], [{ type: 'service', id: 'bot' }, { type: 'service', id: 'bot' }]);
        assert.ok(!JSON.stringify(env).includes(job.id), 'nothing in the event names the job');
        assert.strictEqual(env.payload.kind, 'agent_work');
        assert.strictEqual(env.payload.site, 'bot');
        assert.strictEqual(env.payload.actor, null);
        assert.deepStrictEqual(env.payload.counts, { actions: 1, minutes: 2 });
        assert.match(env.payload.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/, env.payload.at);

        await n.exit(job.id, { reason: 'exited', code: 0, usage: { started_ms: S, wall_ms: 90000, cpu_ms: 1000 } }); // resend: settled already
        assert.strictEqual((await activity()).length, 1);

        const failed = await n.running(S);
        await n.exit(failed.id, { reason: 'failed', code: 1, usage: { started_ms: S, wall_ms: 5000, cpu_ms: 1000 } });
        assert.strictEqual((await activity()).length, 1, 'a failed job is not work the network counts');
    });

    await t.close();
    done();
})();
