'use strict';
// Item 172 (Bot producer): a job's first succeeded exit counts once, anonymously, only when OpenVibe.Run attested it
// as public work at dispatch, Bot can name its kind truthfully, and Network answers AT THAT EXIT that the requester
// and the machine's owner (the lender, for a lent job) both have "Show my AI activity" on. Everything is driven
// through the real ingress (POST /api/v1/jobs with a service token, the device's job frames on /device) and the
// delivered envelope is checked against the rules OpenVibe.Events applies when it accepts a publish.
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { ids, validate } = contracts;
const { activityOf, envelopeOf, kindOf, createActivityProducer, SKILL_RUNNER_ARTIFACT } = require('../server/events/ai-activity');
const { createAiActivityConsent } = require('../server/network');
const { loadConfig } = require('../server/config');
const { startNetwork } = require('./helpers/stubs');
const { boot, check, done } = require('./helpers/app');

const AT = Date.parse('2026-12-20T10:00:37.123Z');
const PROJECT = `prj_${ids.ulid()}`;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The millisecond time inside a ULID (its first ten characters). */
const ulidTime = (u) => [...u.slice(0, 10)].reduce((t, c) => t * 32 + ALPHABET.indexOf(c), 0);

/** What OpenVibe.Events checks before it accepts a service's publish (server/api/publish.js checkOne, server/config.js). */
function eventsAccepts(env, service) {
    const normalized = { trace_id: env.trace_id, priority: 'important', visibility: 'internal', ...env };
    if (!validate('events.event-envelope@1', normalized).valid) return 'events.invalid_envelope';
    if (normalized.source !== service) return 'events.source_mismatch';
    const manifest = contracts.services.get(service);
    const own = `${service.replace(/-/g, '')}.`;
    const declared = ((manifest && manifest.eventsProduced) || []).filter((t) => t.split('.')[0] !== own.slice(0, -1));
    if (!normalized.event_type.startsWith(own) && !declared.includes(normalized.event_type)) return 'events.type_not_allowed';
    return null;
}

(async () => {
    // ── The payload and the envelope, without a server ──
    assert.strictEqual(SKILL_RUNNER_ARTIFACT, require('../server/jobs/dispatch').SKILL_RUNNER_ARTIFACT, 'one skill-runner name');
    assert.strictEqual(kindOf({ class: 'code' }), 'coding_task');
    assert.strictEqual(kindOf({ class: 'function', artifact: { name: SKILL_RUNNER_ARTIFACT, version: '1.0.0' } }), 'agent_work');
    for (const job of [{ class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' } }, { class: 'gpu' }, { class: 'browser' }, { class: 'linux' }, { class: 'desktop' }, null]) {
        assert.strictEqual(kindOf(job), null, `${JSON.stringify(job)} is not labelled: Bot cannot tell what it did`);
    }
    const p = activityOf({ state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: true, kind: 'coding_task' });
    assert.deepStrictEqual(p, { kind: 'coding_task', site: 'bot', at: '2026-12-20T10:00:00.000Z', counts: { actions: 1, minutes: 2 }, actor: null },
        'positive-partial-minute: 61 s of eligible work is 2 started minutes, not 1');
    for (const [wallMs, minutes] of [[0, 0], [1, 1], [29999, 1], [30000, 1], [60000, 1], [60001, 2], [89999, 2], [90000, 2], [120001, 3], [-5, 0]]) {
        const counted = activityOf({ state: 'succeeded', wallMs, atMs: AT, publicWork: true, kind: 'agent_work' });
        assert.strictEqual(counted.counts.minutes, minutes, `${wallMs} ms counts ${minutes} started minutes`);
        assert.ok(validate('ai.activity@1', counted).valid, `the ${wallMs} ms payload is a valid ai.activity@1`);
    }
    assert.ok(validate('ai.activity@1', p).valid, 'the pinned ai.activity@1 validator accepts the payload');
    for (const [why, input] of [
        ['unattested work names nothing', { state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: false, kind: 'coding_task' }],
        ['a truthy non-boolean is not an attestation', { state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: 'yes', kind: 'coding_task' }],
        ['an unknown kind names nothing', { state: 'succeeded', wallMs: 61000, atMs: AT, publicWork: true, kind: null }],
        ['failed names nothing', { state: 'failed', wallMs: 61000, atMs: AT, publicWork: true, kind: 'coding_task' }],
        ['cancelled names nothing', { state: 'cancelled', wallMs: 61000, atMs: AT, publicWork: true, kind: 'coding_task' }],
        ['expired names nothing', { state: 'expired', wallMs: 61000, atMs: AT, publicWork: true, kind: 'coding_task' }],
    ]) assert.strictEqual(activityOf(input), null, why);
    const env = envelopeOf(p);
    assert.strictEqual(env.timestamp, '2026-12-20T10:00:00.000Z', 'the envelope timestamp is the minute, not the exit instant');
    assert.strictEqual(ulidTime(env.event_id.slice(4)), Date.parse('2026-12-20T10:00:00.000Z'), 'the event_id ULID carries the minute only');
    assert.match(env.trace_id, /^[0-9a-f]{32}$/);
    assert.strictEqual(eventsAccepts(env, 'bot'), null, 'Events accepts the envelope from Bot');

    // Bot's migrations: one number each, and the public-work column numbered after every migration main had when it
    // merged (0058, 0059): the SDK refuses a migration older than one already applied, so a lower number stops boot
    // on a database that ran main's. Proven at the boundary: a database migrated with only the files numbered below
    // the public-work one (main's included) takes it on the next boot.
    {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { createTestDb } = require('openvibe-sdk/testing');
        const { MIGRATIONS } = require('../server/db');
        const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f)).sort();
        const numbers = files.map((f) => f.split('_')[0]);
        const twice = numbers.filter((n, i) => numbers.indexOf(n) !== i);
        assert.deepStrictEqual(twice, [], `each migration number is used once: ${twice.join(', ')}`);
        const publicWork = files.filter((f) => /public_work/.test(f));
        assert.deepStrictEqual(publicWork, ['0060_job_public_work.sql']);
        for (const mains of ['0058_job_args_inline.sql', '0059_machine_desk_holds.sql']) {
            assert.ok(files.includes(mains) && mains < publicWork[0], `${publicWork[0]} comes after main's ${mains}`);
        }
        const below = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-public-work-'));
        try {
            for (const f of files.filter((f) => f < publicWork[0])) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(below, f));
            const { db, close } = await createTestDb({ service: 'bot', store: 'pglite', migrations: below, log: { log() {}, warn() {} } });
            try {
                fs.copyFileSync(path.join(MIGRATIONS, publicWork[0]), path.join(below, publicWork[0]));
                const out = await db.migrate({ dir: below, log: { log() {}, warn() {} } });
                assert.deepStrictEqual(out.applied.map((m) => m.id), [publicWork[0].split('_')[0]], 'the next boot applies the public-work column');
                assert.ok(await db.maybe("SELECT 1 FROM information_schema.columns WHERE table_name = 'run_jobs' AND column_name = 'public_work'"));
            } finally { await close(); }
        } finally { fs.rmSync(below, { recursive: true, force: true }); }
    }

    // The switch is off by default, and an off (or consent-less) producer never asks or queues.
    assert.strictEqual(loadConfig({ NODE_ENV: 'test' }).aiActivity.enabled, false, 'BOT_AI_ACTIVITY is off by default');
    const queued = [];
    const fakeOutbox = { emit: async (e) => { queued.push(e); return e; } };
    const asked = [];
    const yes = { showsAiActivity: async (s) => { asked.push(s); return new Map(s.map((x) => [x, true])); } };
    const candidate = { state: 'succeeded', wallMs: 1000, atMs: AT, publicWork: true, job: { class: 'code' }, requester: 'usr_A', machineOwner: 'usr_A' };
    assert.strictEqual(await createActivityProducer({ outbox: fakeOutbox, consent: yes, enabled: false }).afterExit(candidate), null);
    assert.strictEqual(await createActivityProducer({ outbox: fakeOutbox, consent: null, enabled: true }).afterExit(candidate), null);
    assert.strictEqual(await createActivityProducer({ outbox: fakeOutbox, consent: yes, enabled: true }).afterExit({ ...candidate, requester: null }), null,
        'a service\'s job: nobody chose to be counted');
    assert.deepStrictEqual([queued.length, asked.length], [0, 0]);

    // A check Network does not answer in time throws (the caller then counts nothing).
    {
        const net = await startNetwork();
        const consent = createAiActivityConsent({ network: { internalUrl: net.url }, oauth: { clientId: 'bot', clientSecret: 'shh' } }, { timeoutMs: 200 });
        const someone = net.newUser('slow');
        net.setAiActivity(someone.subject, { show_ai_activity: true });
        assert.strictEqual((await consent.showsAiActivity([someone.subject])).get(someone.subject), true);
        net.failAiActivity('hang');
        await assert.rejects(consent.showsAiActivity([someone.subject]), /did not answer/);
        await net.close();
    }

    // ── The real boundary: Run's POST /api/v1/jobs → the device's job_exit → the outbox → Events ──
    const t = await boot({ env: { BOT_AI_ACTIVITY: 'on' } });
    const alex = t.network.newUser('alex');   // machine owner (and requester of owned jobs)
    const bob = t.network.newUser('bob');     // a lent machine's requester
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const newJob = (over = {}) => ({
        id: `job_${ids.ulid()}`, class: 'code', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
        ttl_ms: 60000, limits: { wall_ms: 120000, cpu_ms: 30000, mem_bytes: 268435456 }, ...over,
    });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const activities = () => t.outboxRows('ai.activity');
    const dispatchAs = (sub, body) => t.call('POST', '/api/v1/jobs', { sub, cap: ['bot.job.dispatch'], body });
    const runCall = (method, p, body) => t.call(method, p, { sub: 'svc:run', cap: ['bot.job.dispatch'], body });
    // The reply checked against the pinned bot.job-dispatch-result@1, apart from main's `args_ended` (#803), which Contracts
    // 0.487.0 does not name yet; everything this change touches stays strict, and public_work is never in it.
    const strictReply = (body) => {
        assert.ok(!JSON.stringify(body).includes('public_work'), 'public_work is never in the reply');
        if (!body || !body.job || !('args_ended' in body.job)) return validate('bot.job-dispatch-result@1', body);
        const { args_ended: _ended, ...job } = body.job;
        return validate('bot.job-dispatch-result@1', { ...body, job });
    };
    const caps = (serveOthers = false) => ({ worker: { capabilities: ['worker:function', 'worker:code'], runtime_classes: ['function', 'code'], ...(serveOthers ? { serve_others: true } : {}) } });

    async function nodeFor(owner, { serveOthers = false } = {}) {
        const principal = t.network.addNode({ owner: owner.subject, ref: `worker:${owner.subject}`, name: 'activity-test' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        await c.waitFor((m) => m.type === 'config');
        c.send(frame('status', { capabilities: caps(serveOthers), agent_version: '0.90.0' }));
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities, agent_version FROM devices WHERE id = $1', [deviceId]); return d && d.agent_version === '0.90.0'; });
        const say = (type, fields) => c.send(frame(type, fields));
        const exit = async (id, fields) => {
            const before = c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length;
            say('job_exit', { id, code: null, result: null, ...fields });
            await c.waitFor(() => c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length > before);
        };
        /** Run dispatches through the real API; the device takes and starts the job. */
        const run = async (job, { subject = `user:${owner.subject}`, publicWork } = {}) => {
            const r = await runCall('POST', '/api/v1/jobs', { node_id: deviceId, job, project_id: PROJECT, subject, ...(publicWork === undefined ? {} : { public_work: publicWork }) });
            assert.strictEqual(r.status, 201, r.text);
            const v = strictReply(r.json);
            assert.ok(v.valid, `the dispatch answer keeps the strict job reply contract: ${JSON.stringify(v.errors)}`);
            await c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
            say('ack', { id: job.id });
            say('job_started', { id: job.id, started_ms: Date.now() });
            await poll(async () => (await row(job.id)).state === 'running');
        };
        const succeed = (id) => exit(id, { reason: 'exited', code: 0, result: {}, usage: { started_ms: Date.now() - 61000, wall_ms: 61000 } });
        return { c, deviceId, say, exit, run, succeed };
    }

    const owned = await nodeFor(alex);
    t.network.setAiActivity(alex.subject, { show_ai_activity: true });

    await check('ingress: only Run attests public work, as a boolean; the reply keeps the strict job contract', async () => {
        const job = newJob();
        const body = { node_id: owned.deviceId, job, project_id: PROJECT, subject: `user:${alex.subject}`, public_work: true };
        const other = await dispatchAs('svc:live', body);
        assert.strictEqual(other.status, 403, other.text);
        assert.strictEqual(other.json.code, 'bot.forbidden');
        const bad = await dispatchAs('svc:run', { ...body, public_work: 'yes' });
        assert.strictEqual(bad.status, 422, bad.text);
        assert.strictEqual(await row(job.id), null, 'a refused attestation stores nothing');
        await owned.run(job, { publicWork: true });
        assert.strictEqual((await row(job.id)).public_work, true, 'Run\'s attestation is recorded on the job row');
        const state = await runCall('GET', `/api/v1/jobs/${job.id}`);
        assert.ok(strictReply(state.json).valid, 'GET /api/v1/jobs/:id keeps the contract too');
        assert.ok(!('public_work' in state.json.job), 'public_work is never in the reply');
        // The same job id again with another answer is another job.
        const flip = await runCall('POST', '/api/v1/jobs', { ...body, public_work: false });
        assert.strictEqual(flip.status, 409, flip.text);
        assert.strictEqual(flip.json.code, 'bot.job_id_reused');
        // A Run retry of the very same dispatch is idempotent.
        assert.strictEqual((await runCall('POST', '/api/v1/jobs', body)).status, 201);
        await owned.succeed(job.id);
        assert.strictEqual((await activities()).length, 1);
    });

    await check('the owned public coding job counts once, minute-rounded everywhere, and Events accepts it', async () => {
        const [ev] = await activities();
        assert.strictEqual(ev.payload.kind, 'coding_task');
        assert.deepStrictEqual(ev.payload.counts, { actions: 1, minutes: 2 }, 'positive-partial-minute: the 61 s job counts 2 started minutes');
        assert.ok(validate('ai.activity@1', ev.payload).valid);
        assert.strictEqual(ev.visibility, 'internal');
        // Bot itself, never the job (main #887): Events answers anything else 403 events.activity_metadata.
        assert.deepStrictEqual([ev.actor, ev.subject], [{ type: 'service', id: 'bot' }, { type: 'service', id: 'bot' }]);
        assert.strictEqual(ev.payload.actor, null);
        assert.match(ev.timestamp, /:00\.000Z$/, 'the envelope timestamp is minute-rounded');
        assert.strictEqual(ev.timestamp, ev.payload.at);
        assert.strictEqual(ulidTime(ev.event_id.slice(4)), Date.parse(ev.payload.at), 'the event_id time is the minute');
        const checks = t.network.aiActivityChecks.length;
        // The Link resends its job_exit (a reconnect): acked again, never counted or asked again.
        const jobId = (await t.db.maybe("SELECT id FROM run_jobs WHERE public_work AND state = 'succeeded' ORDER BY created_at LIMIT 1")).id;
        await owned.succeed(jobId);
        assert.strictEqual((await activities()).length, 1, 'a resent job_exit counts nothing');
        assert.strictEqual(t.network.aiActivityChecks.length, checks, 'and asks nothing');
        // Delivered by the relay and accepted by Events' rules.
        await t.app.locals.outbox.outbox.flush();
        const delivered = t.events.events.filter((e) => e.event_type === 'ai.activity');
        assert.strictEqual(delivered.length, 1);
        assert.strictEqual(eventsAccepts(delivered[0], 'bot'), null, 'Events accepts it: envelope, source and the declared exact type');
        assert.strictEqual(delivered[0].timestamp, ev.payload.at, 'the delivered envelope keeps the minute');
        assert.strictEqual(delivered[0].trace_id, ev.trace_id, 'its own trace, not the batch\'s');
        for (const secret of [jobId, owned.deviceId, alex.subject, PROJECT]) assert.ok(!JSON.stringify(delivered[0]).includes(secret), `no ${secret} in the envelope`);
    });

    await check('a non-coding job is never labelled coding_task: a plain function names nothing, a skill job is agent_work', async () => {
        const plain = newJob({ class: 'function' });
        await owned.run(plain, { publicWork: true });
        await owned.succeed(plain.id);
        assert.strictEqual((await activities()).length, 1, 'a thumbnail function is not AI work Bot can name');
        const skill = newJob({ class: 'function', artifact: { name: SKILL_RUNNER_ARTIFACT, version: '1.0.0' } });
        await owned.run(skill, { publicWork: true });
        await owned.succeed(skill.id);
        const acts = await activities();
        assert.strictEqual(acts.length, 2);
        assert.strictEqual(acts[1].payload.kind, 'agent_work');
    });

    await check('unattested work and failed work count nothing', async () => {
        const unattested = newJob();
        await owned.run(unattested);
        assert.strictEqual((await row(unattested.id)).public_work, false);
        await owned.succeed(unattested.id);
        const failed = newJob();
        await owned.run(failed, { publicWork: true });
        await owned.exit(failed.id, { reason: 'exited', code: 1, result: null, usage: { started_ms: Date.now() - 1000, wall_ms: 1000 } });
        assert.strictEqual((await activities()).length, 2);
    });

    await check('consent is read fresh at the exit: never on, or turned off after dispatch, counts nothing; on again counts', async () => {
        t.network.setAiActivity(alex.subject, { show_ai_activity: false });
        const off = newJob();
        await owned.run(off, { publicWork: true });
        await owned.succeed(off.id);
        assert.strictEqual((await activities()).length, 2, 'switched off: nothing');
        t.network.setAiActivity(alex.subject, { show_ai_activity: true });
        const revoked = newJob();
        await owned.run(revoked, { publicWork: true });
        t.network.setAiActivity(alex.subject, { show_ai_activity: false });   // revoked while it runs
        await owned.succeed(revoked.id);
        assert.strictEqual((await activities()).length, 2, 'revoked before the exit: nothing');
        t.network.setAiActivity(alex.subject, { show_ai_activity: true });
        const back = newJob();
        await owned.run(back, { publicWork: true });
        await owned.succeed(back.id);
        assert.strictEqual((await activities()).length, 3, 'on again: the next job counts (no cached answer)');
        assert.deepStrictEqual(t.network.aiActivityChecks.at(-1), [alex.subject], 'an owned job asks its owner');
    });

    await check('a failed, partial or unreachable consent check counts nothing', async () => {
        for (const how of [503, 'partial']) {
            t.network.failAiActivity(how);
            const job = newJob();
            await owned.run(job, { publicWork: true });
            await owned.succeed(job.id);
            assert.strictEqual((await activities()).length, 3, `a ${how} check counts nothing`);
        }
        t.network.failAiActivity(null);
    });

    const lent = await nodeFor(alex, { serveOthers: true });
    await check('a lent job counts only while the requester AND the lender have it on', async () => {
        const on = await t.call('POST', `/api/v1/machines/${lent.deviceId}/shared-jobs`, { user: alex, body: { on: true } });
        assert.strictEqual(on.status, 200, on.text);
        const asBob = { subject: `user:${bob.subject}`, publicWork: true };
        const cases = [[false, true, 3], [true, false, 3], [true, true, 4]];
        for (const [bobOn, alexOn, expected] of cases) {
            t.network.setAiActivity(bob.subject, { show_ai_activity: bobOn });
            t.network.setAiActivity(alex.subject, { show_ai_activity: alexOn });
            const job = newJob();
            await lent.run(job, asBob);
            await lent.succeed(job.id);
            assert.strictEqual((await activities()).length, expected, `requester ${bobOn}, lender ${alexOn}`);
            assert.deepStrictEqual([...t.network.aiActivityChecks.at(-1)].sort(), [alex.subject, bob.subject].sort(), 'both people are asked');
        }
        const last = (await activities()).at(-1);
        assert.strictEqual(last.payload.actor, null, 'nobody is named');
        assert.ok(!JSON.stringify(last).includes(bob.subject) && !JSON.stringify(last).includes(lent.deviceId));
    });

    await check('a job no person asked for never runs, so it never counts', async () => {
        const job = newJob();
        const r = await runCall('POST', '/api/v1/jobs', { node_id: lent.deviceId, job, project_id: PROJECT, subject: null, public_work: true });
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json.code, 'bot.not_owner');
        assert.strictEqual(await row(job.id), null);
        assert.strictEqual((await activities()).length, 4);
    });

    await check('main shared-work behavior: a real lent skill counts anonymously once, with its minutes', async () => {
        const before = (await activities()).length;
        t.network.setAiActivity(alex.subject, { show_ai_activity: true });
        t.network.setAiActivity(bob.subject, { show_ai_activity: true });
        const subject = `user:${bob.subject}`;
        // A shared-machine flag or a successful arbitrary function is not itself public AI work.
        const old = newJob({ class: 'function', artifact: { name: SKILL_RUNNER_ARTIFACT, version: '1.0.0' } });
        await lent.run(old, { subject });
        await lent.succeed(old.id);
        const plain = newJob({ class: 'function' });
        await lent.run(plain, { subject, publicWork: true });
        await lent.succeed(plain.id);
        assert.strictEqual((await activities()).length, before);

        const skill = newJob({ class: 'function', artifact: { name: SKILL_RUNNER_ARTIFACT, version: '1.0.0' } });
        await lent.run(skill, { subject, publicWork: true });
        const exit = { reason: 'exited', code: 0, result: {}, usage: { started_ms: Date.now() - 90000, wall_ms: 90000 } };
        await lent.exit(skill.id, exit);
        const scored = await activities();
        assert.strictEqual(scored.length, before + 1);
        const ev = scored.at(-1);
        // Bot itself, never the job (main #887): Events answers anything else 403 events.activity_metadata.
        assert.deepStrictEqual([ev.actor, ev.subject], [{ type: 'service', id: 'bot' }, { type: 'service', id: 'bot' }]);
        assert.strictEqual(ev.payload.kind, 'agent_work');
        assert.strictEqual(ev.payload.actor, null);
        assert.deepStrictEqual(ev.payload.counts, { actions: 1, minutes: 2 });
        for (const value of [skill.id, lent.deviceId, alex.subject, bob.subject, PROJECT]) {
            assert.ok(!JSON.stringify(ev).includes(value), 'the count identifies neither the work nor its people or machine');
        }
        await lent.exit(skill.id, exit);
        assert.strictEqual((await activities()).length, before + 1, 'a shared-device resend must not recount it');
    });

    await t.close();
    console.log('ai-activity (bot): Run-attested, truthfully-kinded, currently-consented jobs count once, minute-rounded; nothing else');
    done();
})().catch((e) => { console.error(e); process.exit(1); });
