'use strict';
// A refusal before a job started is not always the end of it (plan 51). A Link whose job slots are all taken nacks a
// job `not_ready` ("worker busy"), and Bot marks it failed; when Run asks again with the same work on another device,
// Bot queues the job there and sends it. The Link that refused it remembers its answer to that id and gives it again
// (OpenVibe.Link internal/agent/jobs.go), so that device is never asked again. A job Bot itself refused on a reconnect
// goes out again to the same device, or to another one if it never left Bot. A job refused for any other reason,
// cancelled, or that ever started is never taken back.
//
// The Links here answer like the real one: each remembers its answer to every job id and replays it.
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;
const CAPS = { worker: { capabilities: ['worker:function'], runtime_classes: ['function'] } };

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
    const reused = (detail) => (e) => e.code === 'bot.job_id_reused' && (!detail || e.detail === detail || e.message === detail);
    const HELD = 'this job is held by another device';

    /**
     * A paired Link advertising the function class. Like OpenVibe.Link's agent it answers a job frame once and gives
     * the same answer to the same id again: a nack `not_ready` while `busy`, else an ack (nothing while `silent`).
     */
    async function node() {
        const { robot } = await t.robot(alex);
        const n = { principal: t.network.addNode({ owner: alex.subject, ref: robot.id }), busy: false, silent: false, answers: new Map(), got: [] };
        n.say = (type, fields) => n.c.send(frame(type, fields));
        n.connect = async ({ caps = CAPS } = {}) => {
            n.c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(n.principal)}` } });
            n.c.ws.on('message', (raw) => {
                const m = JSON.parse(String(raw));
                if (m.type !== 'job') return;
                n.got.push(m.job.id);
                if (!n.answers.has(m.job.id)) {
                    if (n.silent) return;
                    n.answers.set(m.job.id, n.busy ? ['nack', { id: m.job.id, fault_code: 'not_ready', message: 'worker busy' }] : ['ack', { id: m.job.id }]);
                }
                n.say(...n.answers.get(m.job.id));
            });
            n.deviceId = (await n.c.waitFor((m) => m.type === 'hello')).device_id;
            await n.c.waitFor((m) => m.type === 'config');
            if (caps) await advertise(n, caps);
        };
        await n.connect();
        return n;
    }
    async function advertise(n, caps) {
        n.say('status', { capabilities: caps });
        await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.capabilities.worker; });
    }
    const sentTo = (n, id) => n.got.filter((x) => x === id).length;
    const settled = (id, state) => poll(async () => (await row(id)).state === state);
    /**
     * Dispatch sent the job to `n`: the row it reads back is queued, or already what `n`'s Link answered (`answered`):
     * the Link's frame can be handled before that read, as on PostgreSQL under load.
     */
    function justSent(res, n, answered) {
        assert.deepStrictEqual([res.sent, res.job.node_id], [true, n.deviceId]);
        assert.ok(['queued', answered].includes(res.job.state), `queued or ${answered}, not ${res.job.state}`);
    }

    /** Dispatch `job` to a busy `n`: its Link refuses it not_ready. */
    async function refusedBusy(n, job) {
        n.busy = true;
        await send(n.deviceId, job);
        await settled(job.id, 'failed');
        n.busy = false;
        const r = await row(job.id);
        assert.deepStrictEqual([r.state, r.fault_code], ['failed', 'not_ready']);
        return r;
    }

    await check('a Link that refused a job as busy is not sent it again: it would give the same answer', async () => {
        const a = await node();
        const job = newJob();
        await refusedBusy(a, job);
        // A slot is free now, but this Link answers this id with its old nack whatever it holds.
        const again = await send(a.deviceId, job);
        assert.deepStrictEqual([again.sent, again.job.state, again.job.fault_code], [false, 'failed', 'not_ready']);
        assert.strictEqual(sentTo(a, job.id), 1, 'the refusing Link gets the job once');
        assert.deepStrictEqual((await row(job.id)).nacked_by, [a.deviceId]);
    });

    await check('a busy refusal is queued and sent to another device, which runs it; never back to one that refused', async () => {
        const a = await node();
        const b = await node();
        const c = await node();
        const job = newJob();
        await refusedBusy(a, job);

        // b is busy too: it refuses, and both refusals are kept.
        b.busy = true;
        const toB = await send(b.deviceId, job);
        justSent(toB, b, 'failed');
        await settled(job.id, 'failed');
        assert.deepStrictEqual((await row(job.id)).nacked_by, [a.deviceId, b.deviceId]);

        // Back to a: it refused this id already, so the job is not sent there.
        await assert.rejects(send(a.deviceId, job), reused(HELD));
        assert.strictEqual(sentTo(a, job.id), 1);

        // c never saw it: it takes it, acks and runs it.
        const toC = await send(c.deviceId, job);
        justSent(toC, c, 'placed');
        assert.strictEqual(toC.job.fault_code, null);
        await settled(job.id, 'placed');
        c.say('job_started', { id: job.id, started_ms: Date.now() });
        await settled(job.id, 'running');
        assert.deepStrictEqual([sentTo(a, job.id), sentTo(b, job.id), sentTo(c, job.id)], [1, 1, 1]);
    });

    await check('a dispatch answers what it did, even when the busy Link refused before its own write returned', async () => {
        const a = await node();
        a.busy = true;
        const job = newJob();
        // The race hosted CI met: the Link's nack lands while dispatch is still recording the send. Hold that write
        // until the refusal is applied, so the order is the same on every run.
        const held = new Proxy(t.db, {
            get(target, k) {
                if (k === 'maybe' || k === 'exec') {
                    return async (sql, params) => {
                        if (/^UPDATE run_jobs SET sent_at/.test(sql)) await settled(job.id, 'failed');
                        return target[k](sql, params);
                    };
                }
                const v = target[k];
                return typeof v === 'function' ? v.bind(target) : v;
            },
        });
        const out = await dispatch(held, a.deviceId, job, { link: t.hub, project: PROJECT, subject: SUBJECT });
        assert.deepStrictEqual([out.sent, out.job.state, out.job.node_id, out.job.fault_code], [true, 'queued', a.deviceId, null]);
        assert.ok(out.job.sent_at != null, 'the answer carries when the job went out');
        const r = await row(job.id);
        assert.deepStrictEqual([r.state, r.fault_code, r.sent_at != null], ['failed', 'not_ready', true], 'the refusal is the job\'s next state');
    });

    await check('dispatch answers the job as it left it, queued and sent, even when the Link answers before Bot reads again', async () => {
        // Each Link's answer is let in before any query dispatch makes after its send: a fast ack (or a busy nack) on
        // PostgreSQL. The answer is the same for the same send, however quick the Link is.
        const after = { answered: null };
        const link = { sendToDevice: (id, f) => {
            const ok = t.hub.sendToDevice(id, f);
            if (ok) after.answered = settled(f.job.id, after.state);
            return ok;
        } };
        const db = new Proxy(t.db, { get: (target, k) => (typeof target[k] === 'function'
            ? async (...a) => { if (after.answered) await after.answered; return target[k](...a); } : target[k]) });
        const lateRead = async (n, job, state) => {
            after.answered = null;
            after.state = state;
            return dispatch(db, n.deviceId, job, { link, project: PROJECT, subject: SUBJECT });
        };

        const a = await node();
        const b = await node();
        const job = newJob();
        await refusedBusy(a, job);
        b.busy = true;
        const toB = await lateRead(b, job, 'failed');
        assert.deepStrictEqual([toB.sent, toB.job.state, toB.job.node_id, toB.job.fault_code], [true, 'queued', b.deviceId, null]);
        assert.strictEqual(typeof toB.job.sent_at, typeof (await row(job.id)).sent_at, 'sent_at as the row keeps it');
        assert.ok(toB.job.sent_at != null);

        const c = await node();
        const fresh = newJob();
        const toC = await lateRead(c, fresh, 'placed');
        assert.deepStrictEqual([toC.sent, toC.job.state, toC.job.node_id], [true, 'queued', c.deviceId]);
        assert.strictEqual((await row(fresh.id)).state, 'placed', 'the ack itself still lands');
    });

    await check('a requeued job carries the request again, even after its long arguments left the row', async () => {
        const a = await node();
        const b = await node();
        const text = 'x'.repeat(5000);
        const job = newJob({ args: { prompt: text } });
        await refusedBusy(a, job);
        // What server/jobs/args-end.js leaves of an ended row: the long text's hash and size only.
        const ended = { prompt: { sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: text.length } };
        await t.db.query(`UPDATE run_jobs SET job = jsonb_set(job, '{args}', '{}'::jsonb), args_ended = $2 WHERE id = $1`, [job.id, JSON.stringify(ended)]);
        const again = await send(b.deviceId, job);
        assert.strictEqual(again.sent, true);
        const r = await row(job.id);
        assert.deepStrictEqual([r.job.args.prompt, r.args_ended], [text, null], 'a resend on a reconnect sends the whole request');
    });

    await check('two dispatches racing a busy job to two devices: one holds it, the other is told so', async () => {
        const a = await node();
        const b = await node();
        const c = await node();
        const job = newJob();
        await refusedBusy(a, job);
        const [toB, toC] = await Promise.allSettled([send(b.deviceId, job), send(c.deviceId, job)]);
        const won = [toB, toC].filter((x) => x.status === 'fulfilled');
        const lost = [toB, toC].filter((x) => x.status === 'rejected');
        assert.deepStrictEqual([won.length, lost.length], [1, 1]);
        assert.ok(reused(HELD)(lost[0].reason), `the loser is told the job is held elsewhere: ${lost[0].reason.message}`);
        const winner = toB.status === 'fulfilled' ? b : c;
        assert.deepStrictEqual([won[0].value.sent, (await row(job.id)).node_id], [true, winner.deviceId]);
        await settled(job.id, 'placed');
        assert.deepStrictEqual([sentTo(winner, job.id), sentTo(winner === b ? c : b, job.id)], [1, 0], 'the job went out once');
        // Run adopts that placement (409 → GET): asking the winner again is the same job, not a second one.
        const same = await send(winner.deviceId, job);
        assert.strictEqual(same.job.node_id, winner.deviceId);
    });

    await check('a job Bot refused on a reconnect before it was ever sent may go to another device', async () => {
        const d = await node();
        const e = await node();
        d.c.ws.close();
        await d.c.waitForClose();
        const job = newJob();
        const queued = await send(d.deviceId, job);
        assert.deepStrictEqual([queued.sent, queued.job.sent_at], [false, null]);
        // d comes back no longer advertising the class: Bot refuses the queued job itself.
        await t.db.query(`UPDATE devices SET capabilities = '{}'::jsonb WHERE id = $1`, [d.deviceId]);
        await d.connect({ caps: null });
        await settled(job.id, 'failed');
        assert.strictEqual((await row(job.id)).fault_code, 'bot.class_unadvertised');

        const toE = await send(e.deviceId, job);
        justSent(toE, e, 'placed');
        await settled(job.id, 'placed');
        assert.deepStrictEqual([sentTo(d, job.id), sentTo(e, job.id)], [0, 1]);
    });

    await check('a job Bot refused on a reconnect after it went out goes again only to the same device', async () => {
        const d = await node();
        const e = await node();
        d.silent = true;   // it got the job; its answer never reached Bot
        const job = newJob();
        assert.strictEqual((await send(d.deviceId, job)).sent, true);
        await poll(async () => sentTo(d, job.id) === 1);
        d.c.ws.close();
        await d.c.waitForClose();
        await t.db.query(`UPDATE devices SET capabilities = '{}'::jsonb WHERE id = $1`, [d.deviceId]);
        await d.connect({ caps: null });
        await settled(job.id, 'failed');
        assert.strictEqual((await row(job.id)).fault_code, 'bot.class_unadvertised');

        // d's Link may hold it: another device is not sent it, so it can never run twice.
        await assert.rejects(send(e.deviceId, job), reused(HELD));
        assert.strictEqual(sentTo(e, job.id), 0);

        // d advertises the class again: the job goes back to it, and its Link answers from what it holds.
        await advertise(d, CAPS);
        d.silent = false;
        const toD = await send(d.deviceId, job);
        justSent(toD, d, 'placed');
        await settled(job.id, 'placed');
    });

    await check('another refusal, other work under the id, a cancel or a start keep the job as it ended', async () => {
        const n = await node();
        const other = await node();

        // The owner's stop is not "busy": the same answer, nothing sent, and another device is told it is held there.
        const stopped = newJob();
        n.answers.set(stopped.id, ['nack', { id: stopped.id, fault_code: 'estopped', message: 'stopped' }]);
        await send(n.deviceId, stopped);
        await settled(stopped.id, 'failed');
        const same = await send(n.deviceId, stopped);
        assert.deepStrictEqual([same.sent, same.job.state, same.job.fault_code], [false, 'failed', 'estopped']);
        await assert.rejects(send(other.deviceId, stopped), reused(HELD));

        // Busy, but the frame under the id changed: still a reused id.
        const changed = newJob();
        await refusedBusy(n, changed);
        await assert.rejects(send(other.deviceId, { ...changed, args: { width: 1 } }), reused('this job id already names another job'));
        assert.strictEqual((await row(changed.id)).state, 'failed');

        // Busy, then cancelled: a cancelled job is never sent again.
        const cancelled = newJob();
        await refusedBusy(n, cancelled);
        await cancel(t.db, cancelled.id, { link: t.hub });
        await assert.rejects(send(other.deviceId, cancelled), reused(HELD));
        assert.strictEqual((await row(cancelled.id)).state, 'failed');
        assert.strictEqual(sentTo(other, cancelled.id), 0);

        // Busy on record, but it had started: work may have run, so it is never taken back.
        const started = newJob();
        await refusedBusy(n, started);
        await t.db.query('UPDATE run_jobs SET started_ms = $2 WHERE id = $1', [started.id, Date.now()]);
        await assert.rejects(send(other.deviceId, started), reused(HELD));
        assert.strictEqual(sentTo(other, started.id), 0);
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
