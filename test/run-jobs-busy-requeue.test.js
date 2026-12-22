'use strict';
// A busy refusal is not the end of a job (plan 51): a Link whose job slots are all taken nacks a job `not_ready`
// ("worker busy") before it starts it, and Bot marks the job failed. When Run asks again with the same work, on the
// same device or another, Bot queues the job again and sends it, instead of answering the old refusal forever. A job
// refused for any other reason, cancelled, or that ever started is never taken back.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const SUBJECT = `user:${alex.subject}`;
    // Required after boot(): it reloads server/, and these must be the same modules the app runs.
    const { dispatch, cancel } = require('../server/jobs/dispatch');

    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const newJob = (over = {}) => ({
        id: `job_${ids.ulid()}`, class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
        ttl_ms: 60000, limits: { wall_ms: 30000, cpu_ms: 30000, mem_bytes: 268435456 }, ...over,
    });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const send = (deviceId, job, opts = {}) => dispatch(t.db, deviceId, job, { link: t.hub, project: PROJECT, subject: SUBJECT, ...opts });
    const jobFrames = (n, id) => n.c.messages.filter((m) => m.type === 'job' && m.job.id === id).length;

    /** A paired Link advertising the function class, connected. */
    async function node() {
        const { robot } = await t.robot(alex);
        const principal = t.network.addNode({ owner: alex.subject, ref: robot.id });
        const n = {};
        n.c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        n.deviceId = (await n.c.waitFor((m) => m.type === 'hello')).device_id;
        await n.c.waitFor((m) => m.type === 'config');
        n.c.send(frame('status', { capabilities: { worker: { capabilities: ['worker:function'], runtime_classes: ['function'] } } }));
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.capabilities.worker; });
        n.say = (type, fields) => n.c.send(frame(type, fields));
        return n;
    }

    /** Dispatch `job` to `n`, wait for its frame, and have the Link refuse it with `fault`. */
    async function refusedBy(n, job, fault, message = 'worker busy') {
        await send(n.deviceId, job);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        n.say('nack', { id: job.id, fault_code: fault, message });
        await poll(async () => (await row(job.id)).state !== 'queued');
        return row(job.id);
    }

    await check('a job the Link refused as busy is queued and sent again when Run asks again', async () => {
        const n = await node();
        const job = newJob();
        const refused = await refusedBy(n, job, 'not_ready');
        assert.deepStrictEqual([refused.state, refused.fault_code], ['failed', 'not_ready']);

        const again = await send(n.deviceId, job);
        assert.strictEqual(again.sent, true, 'the job goes out again');
        assert.deepStrictEqual([again.job.state, again.job.fault_code, again.job.finished_at], ['queued', null, null]);
        await poll(async () => jobFrames(n, job.id) === 2);
        n.say('ack', { id: job.id });
        await poll(async () => (await row(job.id)).state === 'placed');
        n.say('job_started', { id: job.id, started_ms: Date.now() });
        await poll(async () => (await row(job.id)).state === 'running');
    });

    await check('a busy refusal may be sent again to another device, which then holds it', async () => {
        const full = await node();
        const free = await node();
        const job = newJob();
        await refusedBy(full, job, 'shutting_down', 'the Link is stopping');
        const again = await send(free.deviceId, job);
        assert.strictEqual(again.sent, true);
        assert.strictEqual(again.job.node_id, free.deviceId);
        await free.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        assert.strictEqual(jobFrames(full, job.id), 1, 'the busy device is not sent it again');
    });

    await check('another refusal, other work under the id, a cancel or a start keep the job as it ended', async () => {
        const n = await node();
        const other = await node();

        // The owner's stop is not "busy": the same answer, nothing sent, and another device is still a reused id.
        const stopped = newJob();
        await refusedBy(n, stopped, 'estopped', 'stopped');
        const same = await send(n.deviceId, stopped);
        assert.deepStrictEqual([same.sent, same.job.state, same.job.fault_code], [false, 'failed', 'estopped']);
        await assert.rejects(send(other.deviceId, stopped), (e) => e.code === 'bot.job_id_reused');

        // Busy, but the frame under the id changed: still a reused id.
        const changed = newJob();
        await refusedBy(n, changed, 'not_ready');
        await assert.rejects(send(n.deviceId, { ...changed, args: { width: 1 } }), (e) => e.code === 'bot.job_id_reused');
        assert.strictEqual((await row(changed.id)).state, 'failed');

        // Busy, then cancelled: a cancelled job is never sent again.
        const cancelled = newJob();
        await refusedBy(n, cancelled, 'not_ready');
        await cancel(t.db, cancelled.id, { link: t.hub });
        const after = await send(n.deviceId, cancelled);
        assert.strictEqual(after.sent, false);
        assert.strictEqual(after.job.state, 'failed');
        assert.strictEqual(jobFrames(n, cancelled.id), 1);

        // Busy on record, but it had started: work may have run, so it is never taken back.
        const started = newJob();
        await refusedBy(n, started, 'not_ready');
        await t.db.query('UPDATE run_jobs SET started_ms = $2 WHERE id = $1', [started.id, Date.now()]);
        const kept = await send(n.deviceId, started);
        assert.deepStrictEqual([kept.sent, kept.job.state, kept.job.fault_code], [false, 'failed', 'not_ready']);
        assert.strictEqual(jobFrames(n, started.id), 1);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });

async function poll(fn, ms = 20000) {
    const until = Date.now() + ms;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > until) throw new Error('condition not met in time');
        await new Promise((r) => setTimeout(r, 25));
    }
}
