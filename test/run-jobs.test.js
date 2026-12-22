'use strict';
// Jobs on the device link (plan T14 L1, platform.job-frame@1): server/jobs/dispatch.js hands a platform.job@1 job
// to a paired Link, only for a class it advertises, resends it until acked, and meters it into run_usage_outbox
// one reading per wall-clock second (run:<job id>:<n>), backfilled and deduplicated from job_exit; the relay
// delivers each reading to Billing once, and keeps it queued while Billing is unset or down.
const assert = require('assert');
const { ids, validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const SUBJECT = `user:${alex.subject}`;
    // Required after boot(): it reloads server/, and these must be the same modules the app runs.
    const { dispatch, cancel } = require('../server/jobs/dispatch');
    const { createUsageRelay } = require('../server/jobs/metering');

    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const newJob = (over = {}) => ({
        id: `job_${ids.ulid()}`, class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
        ttl_ms: 60000, limits: { wall_ms: 30000, cpu_ms: 30000, mem_bytes: 268435456 }, ...over,
    });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const readings = async (id) => (await t.db.many('SELECT envelope FROM run_usage_outbox WHERE event_id LIKE $1 ORDER BY id', [`run:${id}:%`])).map((r) => r.envelope);
    const send = (deviceId, job, opts = {}) => dispatch(t.db, deviceId, job, { link: t.hub, project: PROJECT, subject: SUBJECT, ...opts });
    const sawJob = (c, id) => c.messages.some((m) => m.type === 'job' && m.job.id === id);

    /** A Network-paired Link advertising `classes`, connected; its capabilities are persisted before it returns. */
    async function node(classes = ['function']) {
        const { robot } = await t.robot(alex);
        const principal = t.network.addNode({ owner: alex.subject, ref: robot.id });
        const n = { principal, c: null, deviceId: null };
        n.connect = async () => {
            n.c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
            n.deviceId = (await n.c.waitFor((m) => m.type === 'hello')).device_id;
            await n.c.waitFor((m) => m.type === 'config');
            return n.c;
        };
        await n.connect();
        n.c.send(frame('status', { capabilities: { worker: { capabilities: classes.map((x) => `worker:${x}`), runtime_classes: classes } } }));
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.capabilities.worker; });
        /** A frame from the Link, then the Bot frame that answers it (or the settle of a no-answer frame). */
        n.say = (type, fields) => n.c.send(frame(type, fields));
        n.exit = async (id, fields) => {
            const before = n.c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length;
            n.say('job_exit', { id, code: null, result: null, ...fields });
            await n.c.waitFor(() => n.c.messages.filter((m) => m.type === 'job_exit_ack' && m.id === id).length > before);
        };
        /** A running job: dispatched, acked, started at `startedMs`. */
        n.running = async (startedMs, over = {}) => {
            const job = newJob(over);
            await send(n.deviceId, job);
            await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
            n.say('ack', { id: job.id });
            n.say('job_started', { id: job.id, started_ms: startedMs });
            await poll(async () => (await row(job.id)).state === 'running');
            return job;
        };
        return n;
    }

    await check('a job reaches its connected Link as a valid job frame and the ack places it', async () => {
        const n = await node();
        const job = newJob();
        const r = await send(n.deviceId, job);
        assert.strictEqual(r.sent, true);
        assert.strictEqual(r.job.state, 'queued');
        const f = await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        assert.deepStrictEqual(f.job, job);
        assert.ok(validate('platform.job-frame@1', f).valid, JSON.stringify(validate('platform.job-frame@1', f).errors));
        n.say('ack', { id: job.id });
        await poll(async () => (await row(job.id)).state === 'placed');
        const again = await send(n.deviceId, job);
        assert.strictEqual(again.sent, false, 'the same job again is idempotent and not resent once acked');
        await assert.rejects(send(n.deviceId, { ...job, args: { width: 1 } }), (e) => e.code === 'bot.job_id_reused');
        await assert.rejects(send(n.deviceId, { ...newJob(), ttl_ms: 0 }), (e) => e.code === 'bot.invalid_job');
        await assert.rejects(send(n.deviceId, newJob(), { project: 'not-a-project' }), (e) => e.code === 'bot.invalid_job');
    });

    // A long text argument leaves the row once the job surely ended (migrations/0054_job_args_end.sql); args_ended keeps
    // its typed SHA-256 and size (server/jobs/ended-args.js).
    const sha = (text) => require('crypto').createHash('sha256').update(text, 'utf8').digest('hex');
    const longText = (c) => c.repeat(5000);

    await check('an ended job keeps a long text as its typed hash; the same request again is the same job, a look-alike object is not', async () => {
        const n = await node();
        const args = { audio_b64: longText('A'), threads: 4 };
        const job = await n.running(Date.now() - 500, { args });
        assert.deepStrictEqual((await row(job.id)).job.args, args, 'whole while it runs');
        assert.strictEqual((await row(job.id)).args_ended, null);
        await n.exit(job.id, { reason: 'exited', code: 0, usage: { wall_ms: 400, started_ms: Date.now() - 500 } });
        const ended = await row(job.id);
        assert.deepStrictEqual(ended.job, { ...job, args: { threads: 4 } }, 'the text is out of the row');
        assert.deepStrictEqual(ended.args_ended, { audio_b64: { sha256: sha(args.audio_b64), bytes: 5000 } });
        assert.strictEqual((await send(n.deviceId, job)).sent, false, 'a repeat is answered with the ended job');
        await assert.rejects(send(n.deviceId, { ...job, args: { ...args, audio_b64: longText('B') } }), (e) => e.code === 'bot.job_id_reused');
        // Objects shaped like what the row keeps are JSON, not the text: never the same request.
        for (const lookalike of [{ ended: { sha256: sha(args.audio_b64), bytes: 5000 } }, { sha256: sha(args.audio_b64), bytes: 5000 },
            { text: { sha256: sha(args.audio_b64), bytes: 5000 } }]) {
            await assert.rejects(send(n.deviceId, { ...job, args: { ...args, audio_b64: lookalike } }), (e) => e.code === 'bot.job_id_reused', JSON.stringify(lookalike));
        }
        await assert.rejects(send(n.deviceId, { ...job, args: { threads: 4 } }), (e) => e.code === 'bot.job_id_reused', 'dropping the text is another request');
    });

    await check('a stored JSON object is never matched by the text it describes, and a repeat sends the stored job', async () => {
        const n = await node();
        const text = longText('C');
        const job = newJob({ args: { audio_b64: { ended: { sha256: sha(text), bytes: 5000 } } } });
        assert.strictEqual((await dispatch(t.db, n.deviceId, job, { link: null, project: PROJECT, subject: SUBJECT })).sent, false, 'stored, not sent');
        await assert.rejects(send(n.deviceId, { ...job, args: { audio_b64: text } }), (e) => e.code === 'bot.job_id_reused');
        assert.ok(!sawJob(n.c, job.id), 'the look-alike request sent nothing');
        assert.strictEqual((await send(n.deviceId, job)).sent, true);
        const f = await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        assert.deepStrictEqual(f.job, (await row(job.id)).job, 'what goes out is the stored job');
    });

    await check('a cancel of a sent job keeps its text until job_exit, also when job_exit changes no state', async () => {
        const n = await node();
        const args = { audio_b64: longText('D') };
        // Acked, cancelled before it started: it may still start, and only its job_exit ends it.
        const resumed = newJob({ args });
        await send(n.deviceId, resumed);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === resumed.id);
        n.say('ack', { id: resumed.id });
        await poll(async () => (await row(resumed.id)).state === 'placed');
        await cancel(t.db, resumed.id, { link: t.hub });
        assert.strictEqual((await row(resumed.id)).state, 'cancelled');
        assert.deepStrictEqual((await row(resumed.id)).job.args, args, 'whole while the Link may still start it');
        n.say('job_started', { id: resumed.id, started_ms: Date.now() - 300 });
        await poll(async () => (await row(resumed.id)).state === 'running');
        assert.deepStrictEqual((await row(resumed.id)).job.args, args, 'whole while it runs after all');
        await n.exit(resumed.id, { reason: 'cancelled', usage: { wall_ms: 300, started_ms: Date.now() - 300 } });
        assert.deepStrictEqual((await row(resumed.id)).job.args, {});
        assert.strictEqual((await row(resumed.id)).args_ended.audio_b64.bytes, 5000);
        // Cancelled, and its job_exit says cancelled too: no state changes, and the text still goes.
        const quiet = newJob({ args });
        await send(n.deviceId, quiet);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === quiet.id);
        n.say('ack', { id: quiet.id });
        await poll(async () => (await row(quiet.id)).state === 'placed');
        await cancel(t.db, quiet.id, { link: t.hub });
        assert.deepStrictEqual((await row(quiet.id)).job.args, args);
        await n.exit(quiet.id, { reason: 'cancelled', usage: { wall_ms: 0 } });
        assert.strictEqual((await row(quiet.id)).state, 'cancelled');
        assert.deepStrictEqual((await row(quiet.id)).job.args, {});
        assert.deepStrictEqual((await row(quiet.id)).args_ended, { audio_b64: { sha256: sha(args.audio_b64), bytes: 5000 } });
    });

    await check('a nack or an end before anything was sent lets the text go; Bot\'s own refusal of a sent job does not', async () => {
        const store = require('../server/jobs/store');
        const n = await node();
        const args = { audio_b64: longText('E') };
        const nacked = newJob({ args });
        await send(n.deviceId, nacked);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === nacked.id);
        n.say('nack', { id: nacked.id, fault_code: 'busy' });
        await poll(async () => (await row(nacked.id)).state === 'failed');
        assert.deepStrictEqual((await row(nacked.id)).job.args, {});
        assert.strictEqual((await row(nacked.id)).args_ended.audio_b64.sha256, sha(args.audio_b64));
        // Sent, then refused by Bot: the Link may hold it.
        const held = newJob({ args });
        await send(n.deviceId, held);
        await store.markRefused(t.db, held.id, 'bot.not_owner', Date.now());
        assert.strictEqual((await row(held.id)).state, 'failed');
        assert.deepStrictEqual((await row(held.id)).job.args, args);
        assert.strictEqual((await row(held.id)).args_ended, null);
        // Never sent: cancelled or refused, it can never run.
        for (const end of [(id) => cancel(t.db, id, { link: t.hub }), (id) => store.markRefused(t.db, id, 'bot.not_owner', Date.now())]) {
            const never = newJob({ args });
            await dispatch(t.db, n.deviceId, never, { link: null, project: PROJECT, subject: SUBJECT });
            await end(never.id);
            assert.strictEqual((await row(never.id)).sent_at, null);
            assert.deepStrictEqual((await row(never.id)).job.args, {});
            assert.strictEqual((await row(never.id)).args_ended.audio_b64.bytes, 5000);
        }
    });

    await check('a cancel racing the send waits for it: the job is sent, cancel-pending, and keeps its text', async () => {
        const n = await node();
        const job = newJob({ args: { audio_b64: longText('F') } });
        let racing = null;
        const frames = [];
        // The cancel comes from another request, outside the send's transaction (db.detached), while the frame goes out.
        const link = { sendToDevice: (id, f) => { frames.push(f); racing = t.db.detached(() => cancel(t.db, job.id, { link: t.hub })); return true; } };
        assert.strictEqual((await dispatch(t.db, n.deviceId, job, { link, project: PROJECT, subject: SUBJECT })).sent, true);
        const { job: cancelled, sent } = await racing;
        assert.strictEqual(frames.length, 1);
        assert.ok(cancelled.sent_at != null, 'the cancel saw the send');
        assert.strictEqual(sent, true, 'so it asks the Link to stop it');
        assert.strictEqual(cancelled.state, 'cancelled');
        assert.deepStrictEqual((await row(job.id)).job.args, job.args, 'whole: the Link holds it and may start it');
    });

    await check('a send that raised, or whose record rolled back, stays maybe sent: a cancel still reaches the Link and the text stays', async () => {
        const n = await node();
        const args = { audio_b64: longText('G') };
        // The frame left, then the socket write raised.
        const raised = newJob({ args });
        const throwing = { sendToDevice: (id, f) => { t.hub.sendToDevice(id, f); throw new Error('the socket write raised'); } };
        await assert.rejects(dispatch(t.db, n.deviceId, raised, { link: throwing, project: PROJECT, subject: SUBJECT }), /raised/);
        // The frame left, then recording it rolled back.
        const lost = newJob({ args });
        const failing = new Proxy(t.db, { get: (db, k) => (k !== 'tx' ? db[k] : (fn, o) => db.tx((tx) => fn(new Proxy(tx, {
            get: (x, m) => (m !== 'exec' ? x[m] : (sql, v) => (/sent_at/.test(sql) ? Promise.reject(new Error('the record rolled back')) : x.exec(sql, v))),
        })), o)) });
        await assert.rejects(dispatch(failing, n.deviceId, lost, { link: t.hub, project: PROJECT, subject: SUBJECT }), /rolled back/);
        for (const job of [raised, lost]) {
            await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
            assert.strictEqual((await row(job.id)).sent_at, null, 'no record that it went out');
            const { job: cancelled, sent } = await cancel(t.db, job.id, { link: t.hub });
            assert.strictEqual(cancelled.state, 'cancelled');
            assert.strictEqual(sent, true, 'the Link may hold it, so it is asked to stop it');
            await n.c.waitFor((m) => m.type === 'job_cancel' && m.id === job.id);
            assert.deepStrictEqual((await row(job.id)).job.args, args, 'whole while the Link may start it');
            assert.strictEqual((await row(job.id)).args_ended, null);
        }
        // A reconnect asks again; the Link's own job_exit ends each, and only then the text goes.
        n.c.close(); await n.c.waitForClose();
        await n.connect();
        for (const job of [raised, lost]) {
            await n.c.waitFor((m) => m.type === 'job_cancel' && m.id === job.id);
            await n.exit(job.id, { reason: 'cancelled', usage: { wall_ms: 0 } });
            assert.deepStrictEqual((await row(job.id)).job.args, {});
            assert.strictEqual((await row(job.id)).args_ended.audio_b64.sha256, sha(args.audio_b64));
        }
    });

    await check('a cancel between the start of a send and the send: nothing goes out, and the text goes once that send settles', async () => {
        const n = await node();
        const job = newJob({ args: { audio_b64: longText('H') } });
        // The send's transaction opens only after the cancel committed.
        const between = new Proxy(t.db, { get: (db, k) => (k !== 'tx' ? db[k] : async (fn, o) => { await cancel(t.db, job.id, { link: t.hub }); return db.tx(fn, o); }) });
        assert.strictEqual((await dispatch(between, n.deviceId, job, { link: t.hub, project: PROJECT, subject: SUBJECT })).sent, false);
        assert.ok(!sawJob(n.c, job.id), 'no job frame');
        const r = await row(job.id);
        assert.strictEqual(r.state, 'cancelled');
        assert.strictEqual(r.sent_at, null);
        assert.strictEqual(r.sends_unsettled, 0);
        assert.deepStrictEqual(r.job.args, {});
        assert.strictEqual(r.args_ended.audio_b64.bytes, 5000);
    });

    await check('a nack after Bot\'s own refusal settles the text and keeps that refusal; after job_exit or a start it changes nothing', async () => {
        const store = require('../server/jobs/store');
        const n = await node();
        const args = { audio_b64: longText('I') };
        // Sent, refused by Bot (provisional: the Link may hold it), then the Link's nack confirms it.
        const job = newJob({ args });
        await send(n.deviceId, job);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        await store.markRefused(t.db, job.id, 'bot.not_owner', Date.now() - 1000);
        const refused = await row(job.id);
        assert.deepStrictEqual(refused.job.args, args);
        n.say('nack', { id: job.id, fault_code: 'busy' });
        await poll(async () => (await row(job.id)).args_ended != null);
        const settled = await row(job.id);
        assert.deepStrictEqual(settled.job.args, {});
        assert.deepStrictEqual(settled.args_ended, { audio_b64: { sha256: sha(args.audio_b64), bytes: 5000 } });
        assert.deepStrictEqual([settled.state, settled.fault_code, settled.finished_at, settled.exit_reason],
            [refused.state, refused.fault_code, refused.finished_at, null], 'Bot\'s refusal stays as it was');
        // job_exit came first: its end is proven, and a later nack rewrites nothing.
        const exited = await n.running(Date.now() - 200, { args });
        await n.exit(exited.id, { reason: 'exited', code: 3, usage: { wall_ms: 200, started_ms: Date.now() - 200 } });
        const proven = await row(exited.id);
        await store.markRefused(t.db, exited.id, 'busy', Date.now(), { nacked: true });
        assert.deepStrictEqual(await row(exited.id), proven);
        // Refused by Bot, then started after all: only its job_exit ends it.
        const late = newJob({ args });
        await send(n.deviceId, late);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === late.id);
        await store.markRefused(t.db, late.id, 'bot.not_owner', Date.now());
        n.say('job_started', { id: late.id, started_ms: Date.now() - 100 });
        await poll(async () => (await row(late.id)).state === 'running');
        await store.markRefused(t.db, late.id, 'busy', Date.now(), { nacked: true });
        assert.strictEqual((await row(late.id)).state, 'running');
        assert.deepStrictEqual((await row(late.id)).job.args, args);
        assert.strictEqual((await row(late.id)).args_ended, null);
    });

    await check('the trigger and the helper agree on a text\'s bytes, hash and the 4096-byte limit', async () => {
        const { identity, digest, LONG_BYTES } = require('../server/jobs/ended-args');
        assert.strictEqual(LONG_BYTES, 4096);
        const n = await node();
        // 'é' is 2 bytes: 2048 of them sit on the limit and stay, 2049 are over it and go.
        const args = { at: '\u00e9'.repeat(2048), over: '\u00e9'.repeat(2049), short: 'x' };
        const job = await n.running(Date.now() - 100, { args });
        await n.exit(job.id, { reason: 'exited', code: 0, usage: { wall_ms: 100, started_ms: Date.now() - 100 } });
        const r = await row(job.id);
        assert.deepStrictEqual(r.job.args, { at: args.at, short: 'x' });
        assert.deepStrictEqual(r.args_ended, { over: digest(args.over) });
        assert.deepStrictEqual(r.args_ended.over, { sha256: sha(args.over), bytes: 4098 });
        assert.deepStrictEqual(identity(r.job, r.args_ended).args, identity(job).args);
        assert.strictEqual((await send(n.deviceId, job)).sent, false, 'the repeat is the same job');
    });

    await check('a class the Link does not advertise is never sent, at dispatch or on a reconnect', async () => {
        const n = await node(['function']);
        const code = newJob({ class: 'code' });
        await assert.rejects(send(n.deviceId, code), (e) => e.code === 'bot.class_unadvertised');
        assert.strictEqual(await row(code.id), null);
        // Stored while the Link is away; it comes back advertising another class only.
        n.c.close(); await n.c.waitForClose();
        const fn = newJob();
        assert.strictEqual((await send(n.deviceId, fn)).sent, false);
        await t.db.query('UPDATE devices SET capabilities = $2 WHERE id = $1', [n.deviceId, JSON.stringify({ worker: { runtime_classes: ['code'] } })]);
        await n.connect();
        await poll(async () => (await row(fn.id)).state === 'failed');
        assert.strictEqual((await row(fn.id)).fault_code, 'bot.class_unadvertised');
        assert.ok(!sawJob(n.c, code.id) && !sawJob(n.c, fn.id), 'no job frame for a class the Link lacks');
    });

    await check('an unacked job is resent on every reconnect until acked, then never again', async () => {
        const n = await node();
        const job = newJob();
        await send(n.deviceId, job);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        n.c.close(); await n.c.waitForClose();
        await n.connect();
        const f = await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        assert.deepStrictEqual(f.job, job);
        n.say('ack', { id: job.id });
        await poll(async () => (await row(job.id)).state === 'placed');
        n.c.close(); await n.c.waitForClose();
        await n.connect();
        await t.wait(300);
        assert.ok(!sawJob(n.c, job.id), 'an acked job is not resent');
    });

    await check('exited 0 writes one reading of quantity 1 per second plus the partial last second', async () => {
        const n = await node();
        const S = 1790935200250;
        const job = await n.running(S);
        n.say('job_usage', { id: job.id, started_ms: S, second: 0, cpu_ms: 640 });
        n.say('job_usage', { id: job.id, started_ms: S, second: 1 });
        await n.exit(job.id, { reason: 'exited', code: 0, result: { url: 'media:object-7' }, usage: { started_ms: S, wall_ms: 2350, cpu_ms: 1800 } });
        const got = await readings(job.id);
        assert.deepStrictEqual(got.map((r) => [r.idempotency_key, r.quantity, r.at]), [
            [`run:${job.id}:0`, 1, new Date(S).toISOString()],
            [`run:${job.id}:1`, 1, new Date(S + 1000).toISOString()],
            [`run:${job.id}:2`, 0.35, new Date(S + 2000).toISOString()],
        ]);
        for (const r of got) {
            assert.ok(validate('platform.usage-sample@1', r).valid);
            assert.deepStrictEqual({ ...r, idempotency_key: undefined, id: undefined, quantity: undefined, at: undefined }, {
                idempotency_key: undefined, id: undefined, quantity: undefined, at: undefined,
                service: 'run', operation: 'function.invoke', unit: 's', resource: job.id, node: n.deviceId,
                source: 'openvibe-link.worker', project: PROJECT, subject: SUBJECT,
            });
            assert.strictEqual(r.id, r.idempotency_key);
        }
        const j = await row(job.id);
        assert.strictEqual(j.state, 'succeeded');
        assert.strictEqual(j.usage_read, 3);
        assert.deepStrictEqual(j.result, { url: 'media:object-7' });
        const ack = n.c.messages.find((m) => m.type === 'job_exit_ack' && m.id === job.id);
        assert.ok(validate('platform.job-frame@1', ack).valid);
    });

    await check('a result with a NUL character still settles the job (it was refused 22P05 and the job hung)', async () => {
        const n = await node();
        const S = 1790935250000;
        const job = await n.running(S);
        await n.exit(job.id, { reason: 'exited', code: 0, result: { text: 'out\u0000put', lines: ['a\u0000'], 'k\u0000': 1 }, usage: { started_ms: S, wall_ms: 1000 } });
        const j = await row(job.id);
        assert.strictEqual(j.state, 'succeeded');
        assert.deepStrictEqual(j.result, { text: 'out\ufffdput', lines: ['a\ufffd'], 'k\ufffd': 1 });
    });

    await check('a lost job_usage is backfilled from job_exit.usage', async () => {
        const n = await node();
        const S = 1790935300000;
        const job = await n.running(S);
        n.say('job_usage', { id: job.id, started_ms: S, second: 0 });
        n.say('job_usage', { id: job.id, started_ms: S, second: 2 });   // second 1 was lost with the link
        await n.exit(job.id, { reason: 'limit', usage: { started_ms: S, wall_ms: 3000 } });
        const got = await readings(job.id);
        assert.deepStrictEqual(got.map((r) => [r.idempotency_key, r.quantity]), [0, 2, 1].map((k) => [`run:${job.id}:${k}`, 1]), 'second 1 written from job_exit; no partial second when wall_ms is whole');
        assert.strictEqual((await row(job.id)).state, 'failed');
    });

    await check('a job the worker could not run says why (job_exit.detail → fault_detail)', async () => {
        const n = await node();
        const job = newJob();
        await send(n.deviceId, job);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        const exit = frame('job_exit', { id: job.id, reason: 'failed', code: null, result: null, detail: 'claude is not installed on this machine', usage: { wall_ms: 0 } });
        assert.ok(validate('platform.job-frame@1', exit).valid, JSON.stringify(validate('platform.job-frame@1', exit).errors));
        await n.exit(job.id, { reason: 'failed', detail: 'claude is not installed on this machine', usage: { wall_ms: 0 } });
        const j = await row(job.id);
        assert.strictEqual(j.state, 'failed');
        assert.strictEqual(j.fault_detail, 'claude is not installed on this machine');
        // Only a failed exit carries one: an exit the process made itself keeps none.
        const ran = await n.running(1790935350000);
        await n.exit(ran.id, { reason: 'exited', code: 1, usage: { started_ms: 1790935350000, wall_ms: 1000 } });
        assert.strictEqual((await row(ran.id)).fault_detail, null);
    });

    await check('job_exit twice writes one set and is acked twice', async () => {
        const n = await node();
        const S = 1790935400000;
        const job = await n.running(S);
        const exit = { reason: 'exited', code: 3, usage: { started_ms: S, wall_ms: 1500 } };
        await n.exit(job.id, exit);
        const first = await readings(job.id);
        await n.exit(job.id, exit);
        await n.exit(job.id, { ...exit, usage: { started_ms: S, wall_ms: 9000 } });   // a different resend changes nothing
        assert.deepStrictEqual(await readings(job.id), first);
        assert.strictEqual(first.length, 2);
        const j = await row(job.id);
        assert.strictEqual(j.state, 'failed');
        assert.strictEqual(Number(j.wall_ms), 1500);
        assert.strictEqual(j.exit_code, 3);
    });

    await check('job_cancel before job_started: the job is cancelled, never started, and nothing is billed', async () => {
        const n = await node();
        const job = newJob();
        await send(n.deviceId, job);
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        n.say('ack', { id: job.id });
        await poll(async () => (await row(job.id)).state === 'placed');
        const r = await cancel(t.db, job.id, { link: t.hub });
        assert.strictEqual(r.sent, true);
        assert.strictEqual(r.job.state, 'cancelled');
        const f = await n.c.waitFor((m) => m.type === 'job_cancel' && m.id === job.id);
        assert.ok(validate('platform.job-frame@1', f).valid);
        await n.exit(job.id, { reason: 'cancelled', usage: { wall_ms: 0 } });
        const j = await row(job.id);
        assert.strictEqual(j.state, 'cancelled');
        assert.strictEqual(j.started_ms, null);
        assert.deepStrictEqual(await readings(job.id), []);
        // Cancelled while the Link is away and never sent: it is not sent on the reconnect either.
        n.c.close(); await n.c.waitForClose();
        const away = newJob();
        await send(n.deviceId, away);
        await cancel(t.db, away.id, { link: t.hub });
        await n.connect();
        await t.wait(300);
        assert.ok(!sawJob(n.c, away.id));
        assert.strictEqual((await row(away.id)).state, 'cancelled');
    });

    await check('usage_read never regresses and a reading is never written twice', async () => {
        const n = await node();
        const S = 1790935500000;
        const job = await n.running(S);
        for (let k = 0; k < 5; k++) n.say('job_usage', { id: job.id, started_ms: S, second: k });
        await poll(async () => (await row(job.id)).usage_read === 5);
        n.say('job_usage', { id: job.id, started_ms: S, second: 1 });   // a replay after a reconnect
        await n.exit(job.id, { reason: 'stopped', usage: { started_ms: S, wall_ms: 2000 } });   // smaller than what was read
        const j = await row(job.id);
        assert.strictEqual(j.usage_read, 5);
        assert.deepStrictEqual((await readings(job.id)).map((r) => r.idempotency_key), [0, 1, 2, 3, 4].map((k) => `run:${job.id}:${k}`));
    });

    await check('a Link never meters another device\'s job, nor seconds past limits.wall_ms', async () => {
        const a = await node();
        const b = await node();
        const S = 1790935600000;
        const job = await a.running(S, { limits: { wall_ms: 2500, cpu_ms: 30000, mem_bytes: 268435456 } });
        b.say('job_usage', { id: job.id, started_ms: S, second: 0 });
        assert.strictEqual((await b.c.waitFor((m) => m.type === 'error')).code, 'bot.unknown_job');
        b.say('job_exit', { id: job.id, reason: 'exited', code: 0, result: null, usage: { started_ms: S, wall_ms: 5000 } });
        await b.c.waitFor(() => b.c.messages.filter((m) => m.type === 'error').length === 2);
        assert.ok(!b.c.messages.some((m) => m.type === 'job_exit_ack'));
        a.say('job_usage', { id: job.id, started_ms: S, second: 2 });   // [2000, 3000) is past the 2500 ms cap
        await a.exit(job.id, { reason: 'limit', usage: { started_ms: S, wall_ms: 2600 } });
        assert.deepStrictEqual((await readings(job.id)).map((r) => [r.idempotency_key, r.quantity]), [[`run:${job.id}:0`, 1], [`run:${job.id}:1`, 1], [`run:${job.id}:2`, 0.5]]);
        assert.strictEqual(Number((await row(job.id)).wall_ms), 2500);
    });

    await check('Billing unset or down keeps readings queued; a later sweep delivers each key once', async () => {
        assert.strictEqual(t.app.locals.usage.enabled, false, 'BOT_BILLING_* unset: no relay');
        const queued = (await t.db.many('SELECT event_id FROM run_usage_outbox ORDER BY id')).map((r) => r.event_id);
        assert.ok(queued.length >= 10);
        assert.strictEqual(await t.app.locals.usage.pending(), queued.length, 'nothing dropped while Billing is unset');

        // A Billing stand-in with POST /api/v1/usage's idempotency: 201 new, 200 identical replay, 409 a different reading.
        const billed = new Map(); const posts = []; let up = false; let clock = Date.now();
        const fetchImpl = async (url, init) => {
            posts.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
            if (!up) return new Response('{}', { status: 503 });
            const r = JSON.parse(init.body); const prev = billed.get(r.idempotency_key);
            if (prev) return new Response('{}', { status: prev === init.body ? 200 : 409 });
            billed.set(r.idempotency_key, init.body);
            return new Response('{}', { status: 201 });
        };
        const config = { ...t.config, billing: { url: 'http://billing.test', token: 'svc-token', intervalMs: 100, timeoutMs: 2000 } };
        const relay = createUsageRelay({ db: t.db, config, fetchImpl, now: () => clock, log: { warn() {} } });
        assert.strictEqual(relay.enabled, true);
        const down = await relay.flush();
        assert.strictEqual(down.sent, 0);
        assert.strictEqual(await relay.pending(), queued.length, 'Billing down: still queued');
        assert.strictEqual(await relay.rejected(), 0);

        up = true; clock += 10 * 60 * 1000;
        const whileDown = posts.length;
        await relay.flush();
        await relay.flush();
        assert.strictEqual(await relay.pending(), 0);
        assert.deepStrictEqual([...billed.keys()].sort(), [...queued].sort());
        assert.deepStrictEqual(posts.slice(whileDown).map((p) => p.body.idempotency_key), queued, 'each key posted once, in queue order');
        assert.ok(posts.every((p) => p.url === 'http://billing.test/api/v1/usage' && p.auth === 'Bearer svc-token'));
        const sentNow = posts.length;
        await relay.flush();
        assert.strictEqual(posts.length, sentNow, 'a later sweep sends nothing again');
        await relay.stop();
    });

    await check('the jobs API serves bot.job.dispatch (dispatch, state with stdout, cancel) to a service only', async () => {
        const n = await node();
        const job = newJob();
        const body = { node_id: n.deviceId, job, project_id: PROJECT, subject: SUBJECT };
        const call = (method, p, opts = {}) => t.call(method, p, { cap: ['bot.job.dispatch'], ...opts });
        // A person, a service without the capability, a node token and no token at all are all refused.
        refused(await call('POST', '/api/v1/jobs', { user: alex, body }), 403, 'bot.forbidden');
        refused(await call('POST', '/api/v1/jobs', { cap: ['bot.robot.read'], body }), 403, 'capability.denied');
        refused(await call('POST', '/api/v1/jobs', { token: t.network.signNode(n.principal), body }), 403, 'bot.forbidden');
        refused(await call('POST', '/api/v1/jobs', { token: null, body }), 401, 'bot.sign_in');
        // project_id is required: Run is the payer.
        refused(await call('POST', '/api/v1/jobs', { body: { ...body, project_id: undefined } }), 422, 'bot.invalid_input');
        // The dispatch reaches the Link once; the same job again is idempotent.
        const r = await call('POST', '/api/v1/jobs', { body });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.sent, true);
        assert.strictEqual(r.json.job.state, 'queued');
        await n.c.waitFor((m) => m.type === 'job' && m.job.id === job.id);
        n.say('ack', { id: job.id });
        await poll(async () => (await row(job.id)).state === 'placed');
        // The same job id again is idempotent: the same row, not sent again once it is placed.
        const again = await call('POST', '/api/v1/jobs', { body });
        assert.strictEqual(again.json.job.id, job.id);
        assert.deepStrictEqual(again.json.job.job, job);
        assert.strictEqual(again.json.sent, false);
        // A class the device does not advertise is refused and never stored.
        const code = newJob({ class: 'code' });
        refused(await call('POST', '/api/v1/jobs', { body: { ...body, job: code } }), 409, 'bot.class_unadvertised');
        assert.strictEqual(await row(code.id), null);
        // GET answers the state and the captured stdout.
        n.say('job_stdout', { id: job.id, chunk_seq: 1, chunk: 'hello\n' });
        await poll(async () => (await call('GET', `/api/v1/jobs/${job.id}`)).json.stdout);
        const got = await call('GET', `/api/v1/jobs/${job.id}`);
        assert.strictEqual(got.status, 200, got.text);
        assert.strictEqual(got.json.job.state, 'placed');
        assert.strictEqual(got.json.stdout.text, 'hello\n');
        // One jobs service (server/jobs/index.js) holds the rings for the device socket and the API.
        assert.deepStrictEqual(t.app.locals.jobs.stdout(job.id), got.json.stdout);
        refused(await call('GET', '/api/v1/jobs/job_00000000000000000000000000'), 404, 'bot.job_not_found');
        refused(await call('POST', '/api/v1/jobs/job_00000000000000000000000000/cancel'), 404, 'bot.job_not_found');
        // Cancel asks the Link to stop it.
        const c = await call('POST', `/api/v1/jobs/${job.id}/cancel`);
        assert.strictEqual(c.status, 200, c.text);
        assert.strictEqual(c.json.job.state, 'cancelled');
        await n.c.waitFor((m) => m.type === 'job_cancel' && m.id === job.id);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });

function refused(res, status, code) {
    assert.strictEqual(res.status, status, `${res.status} ${res.text}`);
    assert.strictEqual(res.json && res.json.code, code, JSON.stringify(res.json));
}

async function poll(fn, ms = 20000) {
    const until = Date.now() + ms;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > until) throw new Error('condition not met in time');
        await new Promise((r) => setTimeout(r, 25));
    }
}
