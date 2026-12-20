'use strict';
// Item 172 (Bot producer): a job's first succeeded exit counts once, anonymously, ONLY when the
// dispatch carried the public-work attestation (recorded on the job row) — success and consent
// to lend prove nothing about publicity, so unattested, private or unknown work names nothing,
// and failed/cancelled/expired jobs name nothing. The raw ai.activity@1 event stays internal
// with a service subject and its own trace_id: no job id, machine, project or subject anywhere.
// Delivery is tested at the real boundary (dispatch → device job_exit → outbox row), for owned
// and lent machines alike.
const assert = require('assert');
const { ids, validate } = require('openvibe-contracts');
const { activityOf, emitActivity } = require('../server/events/ai-activity');
const { boot, check, done } = require('./helpers/app');

const AT = Date.parse('2026-12-20T10:00:37.123Z');
const PROJECT = `prj_${ids.ulid()}`;

(async () => {
    const p = activityOf({ state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: true });
    assert.deepStrictEqual(p,
        { kind: 'coding_task', site: 'bot', at: '2026-12-20T10:00:00.000Z', counts: { actions: 1, minutes: 1 }, actor: null },
        'an attested succeeded job is anonymous, minute-rounded counts only');
    assert.ok(validate('ai.activity@1', p).valid, 'the pinned ai.activity@1 validator accepts the payload');
    assert.equal(activityOf({ state: 'succeeded', wallMs: 10000, atMs: AT, publicWork: true }).counts.minutes, 0, 'minutes round like counts do');
    for (const [why, input] of [
        ['unattested work names nothing', { state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: false }],
        ['missing attestation names nothing', { state: 'succeeded', wallMs: 61000, atMs: AT }],
        ['a truthy non-boolean is not an attestation', { state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: 'yes' }],
        ['failed names nothing', { state: 'failed', wallMs: 61000, atMs: AT, publicWork: true }],
        ['cancelled names nothing', { state: 'cancelled', wallMs: 61000, atMs: AT, publicWork: true }],
        ['expired names nothing', { state: 'expired', wallMs: 61000, atMs: AT, publicWork: true }],
    ]) assert.equal(activityOf(input), null, why);
    assert.equal(activityOf(null), null);

    const sent = [];
    const outbox = { emitIn: async (t, env) => { sent.push(env); return env; } };
    const env = await emitActivity(outbox, {}, { state: 'succeeded', wallMs: 125000, atMs: AT, publicWork: true, jobId: 'job_secret' });
    assert.equal(sent.length, 1);
    assert.equal(env.event_type, 'ai.activity');
    assert.equal(env.visibility, 'internal', 'raw events never publish publicly');
    assert.deepStrictEqual(env.actor, { type: 'service', id: 'bot' });
    assert.deepStrictEqual(env.subject, { type: 'service', id: 'bot' }, 'no job id in the subject');
    assert.match(env.trace_id, /^[0-9a-f]{32}$/, 'the envelope carries its own preset trace_id');
    assert.equal(env.payload.counts.minutes, 2);
    assert.ok(!JSON.stringify(env).includes('job_secret'), 'no job id anywhere in the envelope');
    assert.equal(await emitActivity(outbox, {}, { state: 'succeeded', wallMs: 1000, atMs: AT, publicWork: false }), null);
    assert.equal(sent.length, 1, 'an unattested job queued nothing');

    // ── Delivery at the real boundary: dispatch → device exit → outbox row ──
    const t = await boot();
    const alex = t.network.newUser('alex');   // machine owner and job requester (owned jobs)
    const bob = t.network.newUser('bob');     // lent-machine job requester
    const { dispatch } = require('../server/jobs/dispatch');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const newJob = () => ({
        id: `job_${ids.ulid()}`, class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
        ttl_ms: 60000, limits: { wall_ms: 120000, cpu_ms: 30000, mem_bytes: 268435456 },
    });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const activities = async () => (await t.db.many("SELECT envelope FROM bot_event_outbox ORDER BY id"))
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'ai.activity');
    async function nodeFor(owner, caps) {
        const principal = t.network.addNode({ owner: owner.subject, ref: `worker:${owner.subject}`, name: 'activity-test' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        await c.waitFor((m) => m.type === 'config');
        c.send(frame('status', { capabilities: caps }));
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [deviceId]); return d && d.capabilities && d.capabilities.worker; });
        const say = (type, fields) => c.send(frame(type, fields));
        const exit = async (id, fields) => {
            const before = c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length;
            say('job_exit', { id, code: null, result: null, ...fields });
            await c.waitFor(() => c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length > before);
        };
        const run = async (job, opts, startedMs) => {
            await dispatch(t.db, deviceId, job, { link: t.hub, project: PROJECT, ...opts });
            await c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
            say('ack', { id: job.id });
            say('job_started', { id: job.id, started_ms: startedMs });
            await poll(async () => (await row(job.id)).state === 'running');
        };
        return { c, deviceId, say, exit, run };
    }

    const S = 1790935250000;
    await check('an attested owned job counts once at the outbox boundary, envelope-clean', async () => {
        const n = await nodeFor(alex, { worker: { capabilities: ['worker:function'], runtime_classes: ['function'] } });
        const job = newJob();
        await n.run(job, { subject: `user:${alex.subject}`, publicWork: true }, S);
        assert.strictEqual((await row(job.id)).public_work, true, 'the attestation is recorded on the job row');
        await n.exit(job.id, { reason: 'exited', code: 0, result: {}, usage: { started_ms: S, wall_ms: 61000 } });
        const acts = await activities();
        assert.strictEqual(acts.length, 1, 'exactly one activity event');
        const ev = acts[0];
        assert.strictEqual(ev.visibility, 'internal');
        assert.deepStrictEqual(ev.subject, { type: 'service', id: 'bot' });
        assert.deepStrictEqual(ev.payload, { kind: 'coding_task', site: 'bot', at: ev.payload.at, counts: { actions: 1, minutes: 1 }, actor: null });
        assert.ok(validate('ai.activity@1', ev.payload).valid, 'the queued payload passes the pinned validator');
        assert.match(ev.trace_id, /^[0-9a-f]{32}$/);
        assert.ok(!JSON.stringify(ev).includes(job.id), 'no job id in the full envelope');
    });

    await check('an unattested owned job and an attested failed job queue nothing', async () => {
        const n = await nodeFor(alex, { worker: { capabilities: ['worker:function'], runtime_classes: ['function'] } });
        const unattested = newJob();
        await n.run(unattested, { subject: `user:${alex.subject}` }, S);
        assert.strictEqual((await row(unattested.id)).public_work, false, 'no attestation, no count');
        await n.exit(unattested.id, { reason: 'exited', code: 0, result: {}, usage: { started_ms: S, wall_ms: 1000 } });
        const failed = newJob();
        await n.run(failed, { subject: `user:${alex.subject}`, publicWork: true }, S);
        await n.exit(failed.id, { reason: 'failed', code: 1, result: null, usage: { started_ms: S, wall_ms: 1000 } });
        assert.strictEqual((await activities()).length, 1, 'only the attested success counted');
    });

    await check('an attested lent job (another person, consenting machine) counts', async () => {
        const n = await nodeFor(alex, { worker: { capabilities: ['worker:function'], runtime_classes: ['function'], serve_others: true } });
        const on = await t.call('POST', `/api/v1/machines/${n.deviceId}/shared-jobs`, { user: alex, body: { on: true } });
        assert.strictEqual(on.status, 200, on.text);
        const job = newJob();
        await n.run(job, { subject: `user:${bob.subject}`, publicWork: true }, S);
        await n.exit(job.id, { reason: 'exited', code: 0, result: {}, usage: { started_ms: S, wall_ms: 1000 } });
        const acts = await activities();
        assert.strictEqual(acts.length, 2, 'the lent attested job counted too');
        assert.ok(validate('ai.activity@1', acts[1].payload).valid);
        assert.ok(!JSON.stringify(acts[1]).includes(job.id), 'no job id in the lent envelope either');
    });

    await t.close();
    console.log('ai-activity (bot): attested owned+lent jobs count internally at the boundary; unattested/failed never do');
    done();
})().catch((e) => { console.error(e); process.exit(1); });
