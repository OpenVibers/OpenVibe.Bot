'use strict';
// Caption system 3/4 (plan-captions-1223): a job may name its big input by reference, `args.audio = { ref, sha256,
// bytes, type }`, beside the old `args.audio_b64` for one release. Bot hands the worker the ref, and run_jobs never
// keeps the sound: a 10 s piece (~426 KB as base64) used to sit in every row. A Link that reads only `audio_b64` still
// gets it every time the job is sent, a resend on a reconnect included: the row's `job` keeps the ref and
// args_inline_ended the copy's SHA-256 and size; the copy itself waits outside run_jobs, in run_job_inputs, only until the
// Link answers or the job's ttl runs out.
//   node test/run-jobs-input-ref.test.js
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;
const CAPS = { worker: { capabilities: ['worker:linux'], runtime_classes: ['linux'] } };
const SOUND = crypto.randomBytes(320 * 1024);   // a 10 s 16 kHz mono piece
const B64 = SOUND.toString('base64');
const REF = { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: crypto.createHash('sha256').update(SOUND).digest('hex'), bytes: SOUND.length, type: 'audio/wav' };

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const SUBJECT = `user:${alex.subject}`;
    const { dispatch } = require('../server/jobs/dispatch');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const asRun = { sub: 'svc:run', cap: ['bot.job.dispatch'] };
    const row = (id) => t.db.maybe('SELECT *, octet_length(r::text) AS row_bytes, r::text AS whole FROM run_jobs r WHERE id = $1', [id]);
    const input = (id) => t.db.maybe('SELECT * FROM run_job_inputs WHERE job_id = $1', [id]);
    const store = require('../server/jobs/store');
    const shaOf = (text) => ({ sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) });

    /** A paired Link advertising linux; `got` holds every job frame it was sent; `busy` nacks not_ready (once per id). */
    async function node() {
        const { robot } = await t.robot(alex);
        const n = { principal: t.network.addNode({ owner: alex.subject, ref: robot.id }), got: [], busy: false };
        n.connect = async () => {
            n.c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(n.principal)}` } });
            n.c.ws.on('message', (raw) => {
                const m = JSON.parse(String(raw));
                if (m.type !== 'job') return;
                n.got.push(m.job);
                if (n.busy) n.c.send(frame('nack', { id: m.job.id, fault_code: 'not_ready', message: 'worker busy' }));
            });
            n.deviceId = (await n.c.waitFor((m) => m.type === 'hello')).device_id;
            await n.c.waitFor((m) => m.type === 'config');
            n.c.send(frame('status', { capabilities: CAPS }));
            await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [n.deviceId]); return d && d.capabilities.worker; });
        };
        /** The Link takes the job (ack), and Bot has written it down. */
        n.ack = async (id) => { n.c.send(frame('ack', { id })); await poll(async () => (await row(id)).state === 'placed'); };
        await n.connect();
        return n;
    }
    const job = (args) => ({
        id: `job_${ids.ulid()}`, class: 'linux', artifact: { name: 'openvibe-asr', version: '1.0.0' }, args,
        ttl_ms: 30000, limits: { wall_ms: 60000, cpu_ms: 240000, mem_bytes: 2147483648 },
    });
    const post = (n, j) => t.call('POST', '/api/v1/jobs', { ...asRun, body: { node_id: n.deviceId, job: j, project_id: PROJECT, subject: SUBJECT } });
    const frameOf = async (n, id, count = 1) => { await poll(() => n.got.filter((x) => x.id === id).length >= count); return n.got.filter((x) => x.id === id)[count - 1]; };

    const a = await node();

    await check('a ref beside audio_b64: the worker gets both; once the Link took it, the row holds no sound and stays under 4 KB', async () => {
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        const r = await post(a, j);
        assert.strictEqual(r.status, 201, `${r.status} ${r.text.slice(0, 200)}`);
        assert.ok(!r.text.includes(B64.slice(0, 64)), 'the answer carries no sound');
        const f = await frameOf(a, j.id);
        assert.strictEqual(f.args.audio_b64, B64, 'a Link that reads only audio_b64 still gets the sound');
        assert.deepStrictEqual(f.args.audio, REF, 'the worker gets the ref');
        const queued = await row(j.id);
        assert.strictEqual(queued.state, 'queued', 'the Link has not answered yet');
        assert.ok(!queued.whole.includes(B64.slice(0, 64)), 'no sound anywhere in the row, before the Link answers too');
        assert.ok(queued.row_bytes < 4096, `the queued row is ${queued.row_bytes} bytes`);
        assert.deepStrictEqual(queued.job.args, { audio: REF, threads: 4 }, 'the job in the row never holds the copy');
        const waits = await input(j.id);
        assert.deepStrictEqual(waits.inline, { audio_b64: B64 }, 'kept outside run_jobs until the Link answers');
        assert.strictEqual(Number(waits.expires_at), Number(queued.created_at) + j.ttl_ms, 'and no longer than the job\'s ttl');
        assert.strictEqual(waits.subject, SUBJECT, 'erased with the account');
        const waiting = await t.call('GET', `/api/v1/jobs/${j.id}`, asRun);
        assert.ok(!waiting.text.includes(B64.slice(0, 64)), 'GET /jobs/:id never shows the copy');
        await a.ack(j.id);
        const kept = await row(j.id);
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        assert.ok(!kept.whole.includes(B64.slice(0, 64)), 'no sound anywhere in the row');
        assert.deepStrictEqual(kept.job.args, { audio: REF, threads: 4 });
        assert.strictEqual(await input(j.id), null, 'the ack took the copy');
        assert.deepStrictEqual(kept.args_inline_ended, { audio_b64: shaOf(B64) });
        assert.strictEqual(kept.args_ended, null, 'the sweep has not looked at it yet');
        const shown = await t.call('GET', `/api/v1/jobs/${j.id}`, asRun);
        assert.strictEqual(shown.status, 200);
        assert.deepStrictEqual(shown.json.job.job.args, { audio: REF, threads: 4 });
        assert.deepStrictEqual(shown.json.job.args_ended, { audio_b64: shaOf(B64) }, 'shown by its hash');
    });

    await check('the same request twice at once is one job, sent whole again; another body under its id is refused', async () => {
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        const [r1, r2] = await Promise.all([post(a, j), post(a, j)]);
        assert.deepStrictEqual([r1.status, r2.status], [201, 201], `${r1.status} ${r2.status} ${r1.text.slice(0, 120)} ${r2.text.slice(0, 120)}`);
        const again = await frameOf(a, j.id, 2);
        assert.strictEqual(again.args.audio_b64, B64, 'the repeat goes out whole');
        assert.strictEqual((await t.db.one('SELECT count(*)::int AS n FROM run_jobs WHERE id = $1', [j.id])).n, 1);
        const other = await post(a, { ...j, args: { audio: REF, audio_b64: B64, threads: 2 } });
        assert.strictEqual(other.status, 409, other.text);
        const refOnly = await post(a, { ...j, args: { audio: REF, threads: 4 } });
        assert.strictEqual(refOnly.status, 409, 'without the inline copy it is another request');
    });

    await check('a short sound beside its ref is left out of the row too, and its repeat is the same request', async () => {
        const tiny = crypto.randomBytes(900);
        const ref = { ...REF, sha256: crypto.createHash('sha256').update(tiny).digest('hex'), bytes: tiny.length };
        const j = job({ audio: ref, audio_b64: tiny.toString('base64') });
        assert.strictEqual((await post(a, j)).status, 201);
        assert.deepStrictEqual((await row(j.id)).job.args, { audio: ref });
        const again = await post(a, j);
        assert.strictEqual(again.status, 201, again.text.slice(0, 200));
    });

    await check('a ref alone is handed to the worker as it is', async () => {
        const j = job({ audio: REF, threads: 4 });
        assert.strictEqual((await post(a, j)).status, 201);
        assert.deepStrictEqual((await frameOf(a, j.id)).args, { audio: REF, threads: 4 });
        const kept = await row(j.id);
        assert.ok(kept.row_bytes < 4096);
        assert.strictEqual(kept.args_ended, null, 'nothing was left out');
    });

    await check('an old job, audio_b64 alone, still goes to an old worker whole', async () => {
        const j = job({ audio_b64: B64, threads: 4 });
        assert.strictEqual((await post(a, j)).status, 201);
        assert.strictEqual((await frameOf(a, j.id)).args.audio_b64, B64);
        assert.strictEqual((await row(j.id)).job.args.audio_b64, B64, 'kept until the sweep, as before');
    });

    await check('an inline copy that is not the named sound, or a malformed ref, is refused', async () => {
        const other = crypto.randomBytes(1000).toString('base64');
        for (const args of [
            { audio: REF, audio_b64: other },
            { audio: REF, audio_b64: `${B64.slice(0, -4)}!!!!` },
            { audio: { ...REF, bytes: REF.bytes + 1 }, audio_b64: B64 },
            { audio: { ...REF, sha256: 'ABC' } },
            { audio: { ...REF, bytes: 0 } },
            { audio: { ...REF, type: 'wav' } },
        ]) {
            const r = await post(a, job(args));
            assert.strictEqual(r.status, 422, `${JSON.stringify(args).slice(0, 160)}: ${r.status}`);
            assert.strictEqual(r.json.code, 'bot.invalid_job');
        }
        const plain = job({ audio: { ref: 'main', path: 'x' }, audio_b64: 'AAAA' });
        assert.strictEqual((await post(a, plain)).status, 201, 'an object that is not a ref is an ordinary argument');
    });

    await check('an object whose keys only join to the ref\'s names, or whose ref no store minted, is an ordinary argument', async () => {
        for (const audio of [
            { 'bytes,ref,sha256,type': 1 }, { 'bytes,ref': 1, 'sha256,type': 2 },
            { ...REF, ref: 'main' }, { ...REF, ref: 'https://evil.example/a.wav' }, { ...REF, ref: `jin_${ids.ulid()}` }, { ...REF, ref: `ji_${'a'.repeat(33)}` }, { ...REF, ref: `ji_${'A'.repeat(32)}` },
            { ...REF, extra: 1 }, { ref: REF.ref, sha256: REF.sha256, bytes: REF.bytes },
        ]) {
            const j = job({ audio, audio_b64: 'AAAA', threads: 4 });
            const r = await post(a, j);
            assert.strictEqual(r.status, 201, `${JSON.stringify(audio).slice(0, 80)}: ${r.status} ${r.text.slice(0, 200)}`);
            assert.deepStrictEqual((await frameOf(a, j.id)).args, j.args, 'handed to the worker as it is');
            const kept = await row(j.id);
            assert.deepStrictEqual(kept.job.args, j.args, 'kept as the request');
            assert.strictEqual(kept.args_inline_ended, null);
        }
    });

    await check('the descriptor openvibe-sdk/job-inputs put() returns, expires_at and all, is a ref: the row holds no sound', async () => {
        const { createJobInputs } = require('openvibe-sdk/job-inputs');
        const put = await createJobInputs().put(SOUND, { scope: 'svc:run', type: 'audio/wav' });
        assert.ok(put.expires_at, 'put() adds expires_at');
        const j = job({ audio: put, audio_b64: B64, threads: 4 });
        const [r, r2] = await Promise.all([post(a, j), post(a, j)]);
        assert.deepStrictEqual([r.status, r2.status], [201, 201], `${r.status} ${r2.status} ${r.text.slice(0, 200)}`);
        assert.deepStrictEqual((await frameOf(a, j.id)).args, j.args, 'the worker gets the descriptor and the copy');
        assert.deepStrictEqual((await frameOf(a, j.id, 2)).args, j.args, 'the same request twice is one job, sent whole again');
        assert.strictEqual((await t.db.one('SELECT count(*)::int AS n FROM run_jobs WHERE id = $1', [j.id])).n, 1);
        const kept = await row(j.id);
        assert.ok(!kept.whole.includes(B64.slice(0, 64)), 'no sound anywhere in the row');
        assert.deepStrictEqual(kept.job.args, { audio: put, threads: 4 });
        assert.deepStrictEqual(kept.args_inline_ended, { audio_b64: shaOf(B64) });
        const wrong = await post(a, job({ audio: put, audio_b64: crypto.randomBytes(64).toString('base64') }));
        assert.strictEqual(wrong.status, 422, 'and its copy must be the bytes it names');
    });

    await check('a fresh put of the same input repeats one job; a different media type does not', async () => {
        const inputs = require('openvibe-sdk/job-inputs').createJobInputs();
        const put = () => inputs.put(SOUND, { scope: 'svc:run', type: 'audio/wav' });
        const first = await put(), second = await put();
        assert.notStrictEqual(first.ref, second.ref);
        const j = job({ audio: first, threads: 4 });
        const retry = (audio) => post(a, { ...j, args: { ...j.args, audio } });
        assert.strictEqual((await post(a, j)).status, 201);
        assert.strictEqual((await retry(second)).status, 201);
        assert.strictEqual((await retry({ ...second, type: 'audio/webm' })).status, 409);
        assert.deepStrictEqual((await row(j.id)).job.args, j.args, 'a repeat does not replace the original descriptor');
    });

    await check('a ref and its type in the grammar Run accepts are taken: a media type with parameters', async () => {
        for (const audio of [
            { ...REF, type: 'audio/webm; codecs=opus' },
            { ...REF, type: 'audio/L16;rate=16000' },
            { ...REF, expires_at: '2026-12-23T10:00:00.000Z' },
        ]) {
            const r = await post(a, job({ audio, audio_b64: B64 }));
            assert.strictEqual(r.status, 201, `${JSON.stringify(audio)}: ${r.status} ${r.text.slice(0, 200)}`);
        }
        for (const audio of [
            { ...REF, type: 'audio/wav; codecs' }, { ...REF, expires_at: 'soon' }, { ...REF, expires_at: 17 },
            { ...REF, sha256: [REF.sha256] }, { ...REF, bytes: '320' }, { ...REF, type: 7 },
        ]) {
            const r = await post(a, job({ audio }));
            assert.strictEqual(r.status, 422, JSON.stringify(audio));
            assert.strictEqual(r.json.code, 'bot.invalid_job');
        }
    });

    await check('a check job Run makes, whose matrix has the axes ref, sha256 and bytes, goes to the worker as it is', async () => {
        // OpenVibe.Run server/checks/service.js passes a repository's strategy.matrix combination as one argument and
        // judges no ref in it (its refsOf runs on its own POST only); Bot gets the job through the same POST /api/v1/jobs.
        const sha = crypto.createHash('sha256').update('x').digest('hex');
        for (const matrix of [
            { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: 'abc', bytes: 128 },
            { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: sha, bytes: 128 },
            { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: 'main', bytes: 'x' },
            { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: sha, bytes: 128, type: 'audio/wav', os: 'linux' },
        ]) {
            const j = { ...job({ kind: 'check', repo: 'https://github.com/o/r.git', sha: 'a'.repeat(40), matrix, ref: 'refs/heads/main' }), artifact: { name: 'openvibe-codes', version: '1.0.0' } };
            const r = await post(a, j);
            assert.strictEqual(r.status, 201, `${JSON.stringify(matrix)}: ${r.status} ${r.text.slice(0, 200)}`);
            assert.deepStrictEqual((await frameOf(a, j.id)).args, j.args, 'the worker gets the matrix as it was sent');
            assert.deepStrictEqual((await row(j.id)).job.args, j.args);
        }
    });

    await check('five-axis-matrix: a check job\'s matrix with all five descriptor axes is a matrix; the same object elsewhere is a malformed ref', async () => {
        // A workflow may name its axes ref, sha256, bytes, type and expires_at: put()'s own keys, with a ji_ ref. Run's
        // check job (server/checks/service.js) passes that combination as args.matrix unchecked; Bot keeps and sends it.
        const matrix = { ref: `ji_${crypto.randomBytes(16).toString('hex')}`, sha256: 'abc', bytes: 128, type: 'audio/wav', expires_at: '2026-12-23T10:00:00Z' };
        const checkJob = (args, artifact = { name: 'openvibe-codes', version: '1.0.0' }) => ({ ...job({ kind: 'check', repo: 'https://github.com/o/r.git', sha: 'a'.repeat(40), ...args, ref: 'refs/heads/main' }), artifact });
        const j = checkJob({ matrix, matrix_b64: 'AAAA' });
        const r = await post(a, j);
        assert.strictEqual(r.status, 201, `${r.status} ${r.text.slice(0, 200)}`);
        assert.deepStrictEqual((await frameOf(a, j.id)).args, j.args, 'the worker gets the matrix intact');
        const kept = await row(j.id);
        assert.deepStrictEqual(kept.job.args, j.args, 'the row keeps the matrix, and nothing beside it is taken for a copy');
        assert.strictEqual(kept.args_inline_ended, null);
        assert.strictEqual(await input(j.id), null);
        // The same object as any other argument, or as the matrix of a job Run's checks did not make, is a malformed ref.
        for (const bad of [
            job({ audio: matrix }),
            job({ matrix }),
            checkJob({ audio: matrix, matrix: { os: 'linux' } }),
            checkJob({ matrix }, { name: 'openvibe-asr', version: '1.0.0' }),
            { ...job({ kind: 'build', matrix }), artifact: { name: 'openvibe-codes', version: '1.0.0' } },
        ]) {
            const refused = await post(a, bad);
            assert.strictEqual(refused.status, 422, `${JSON.stringify(bad.args).slice(0, 120)}: ${refused.status}`);
            assert.strictEqual(refused.json.code, 'bot.invalid_job');
        }
    });

    await check('another long text beside a ref still leaves the row hours after the end, with the sound', async () => {
        const argsEnd = require('../server/jobs/args-end');
        const { cancel } = require('../server/jobs/dispatch');
        const note = 'n'.repeat(argsEnd.LONG_BYTES + 1);
        const j = job({ audio: REF, audio_b64: B64, note, threads: 4 });
        assert.strictEqual((await post(a, j)).status, 201);
        const f = await frameOf(a, j.id);
        assert.deepStrictEqual([f.args.audio_b64, f.args.note], [B64, note], 'the worker gets the job whole');
        await cancel(t.db, j.id, { link: t.hub });
        const ended = await row(j.id);
        assert.strictEqual(ended.state, 'cancelled');
        await argsEnd.sweep(t.db, { since: Number(ended.created_at), now: Number(ended.updated_at) + argsEnd.KEEP_MS + 60_000 });
        const kept = await row(j.id);
        assert.deepStrictEqual(kept.job.args, { audio: REF, threads: 4 }, 'neither the note nor the sound is left in the row');
        assert.deepStrictEqual(kept.args_ended, { note: shaOf(note) }, 'the sweep took the note');
        assert.deepStrictEqual(kept.args_inline_ended, { audio_b64: shaOf(B64) });
        assert.strictEqual(await input(j.id), null, 'the cancel dropped the copy');
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        const shown = await t.call('GET', `/api/v1/jobs/${j.id}`, asRun);
        assert.deepStrictEqual(Object.keys(shown.json.job.args_ended).sort(), ['audio_b64', 'note']);
        const again = await post(a, j);
        assert.strictEqual(again.status, 201, `the same request again is still the same job: ${again.text.slice(0, 200)}`);
    });

    await check('a short sound beside a long note: the sound never enters the job, and the sweep still takes the note', async () => {
        const argsEnd = require('../server/jobs/args-end');
        const { cancel } = require('../server/jobs/dispatch');
        const tiny = crypto.randomBytes(600);
        const short = tiny.toString('base64');
        const ref = { ...REF, sha256: crypto.createHash('sha256').update(tiny).digest('hex'), bytes: tiny.length };
        const note = 'n'.repeat(argsEnd.LONG_BYTES + 1);
        const j = job({ audio: ref, audio_b64: short, note });
        assert.strictEqual((await post(a, j)).status, 201);
        assert.deepStrictEqual((await frameOf(a, j.id)).args, j.args, 'the worker gets the job whole');
        assert.deepStrictEqual((await row(j.id)).job.args, { audio: ref, note }, 'the job in the row holds no sound');
        await cancel(t.db, j.id, { link: t.hub });
        const ended = await row(j.id);
        assert.ok(!ended.whole.includes(short), 'the cancel left no sound in the row');
        await argsEnd.sweep(t.db, { since: Number(ended.created_at), now: Number(ended.updated_at) + argsEnd.KEEP_MS + 60_000 });
        const kept = await row(j.id);
        assert.deepStrictEqual(kept.job.args, { audio: ref }, 'the note left with the sweep');
        assert.ok(!kept.whole.includes(short), 'no sound in the row');
        assert.deepStrictEqual([kept.args_ended, kept.args_inline_ended], [{ note: shaOf(note) }, { audio_b64: shaOf(short) }]);
        const again = await post(a, j);
        assert.strictEqual(again.status, 201, `the same request again is still the same job: ${again.text.slice(0, 200)}`);
        assert.strictEqual((await post(a, { ...j, args: { audio: ref, audio_b64: short, note: `${note}x` } })).status, 409, 'another note is another job');
    });

    await check('a job its first send could not reach goes out whole on the reconnect, until the Link takes it', async () => {
        const b = await node();
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        const old = job({ audio_b64: B64, threads: 4 });
        b.c.ws.close();
        await poll(() => !t.hub.isOnline(b.deviceId));
        assert.strictEqual((await dispatch(t.db, b.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT })).sent, false);
        assert.strictEqual((await dispatch(t.db, b.deviceId, old, { link: t.hub, project: PROJECT, subject: SUBJECT })).sent, false);
        await b.connect();
        assert.deepStrictEqual((await frameOf(b, j.id)).args, { audio: REF, audio_b64: B64, threads: 4 }, 'an audio_b64-only Link still gets the sound');
        assert.deepStrictEqual((await frameOf(b, old.id)).args, { audio_b64: B64, threads: 4 }, 'a job without a ref, as before');
        // Sent, but the socket closed before the Link answered: the reconnect sends it whole again.
        b.c.ws.close();
        await poll(() => !t.hub.isOnline(b.deviceId));
        await b.connect();
        assert.strictEqual((await frameOf(b, j.id, 2)).args.audio_b64, B64, 'sent whole again while unanswered');
        await b.ack(j.id);
        const kept = await row(j.id);
        assert.ok(!kept.whole.includes(B64.slice(0, 64)), 'no sound once the Link took it');
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        assert.strictEqual(await input(j.id), null, 'nor outside it');
    });

    await check('a Link that never answers, and nobody cancels: the sound goes when the job\'s ttl runs out, and the job is not sent without it', async () => {
        const b = await node();
        const voice = crypto.randomBytes(32 * 1024);
        const b64 = voice.toString('base64');
        const ref = { ...REF, sha256: crypto.createHash('sha256').update(voice).digest('hex'), bytes: voice.length };
        const j = job({ audio: ref, audio_b64: b64, threads: 4 });
        b.c.ws.close();
        await poll(() => !t.hub.isOnline(b.deviceId));
        assert.strictEqual((await dispatch(t.db, b.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT })).sent, false);
        const queued = await row(j.id);
        assert.ok(!queued.whole.includes(b64.slice(0, 64)), 'the queued row never holds the sound');
        const end = Number(queued.created_at) + j.ttl_ms;
        // The clock moved on: a resend just before the end still carries the copy, from the end on nothing reads it.
        assert.strictEqual((await store.unacked(t.db, b.deviceId, end - 1)).find((r) => r.id === j.id).args_inline.audio_b64, b64);
        assert.strictEqual((await store.unacked(t.db, b.deviceId, end)).find((r) => r.id === j.id).args_inline, null, 'never read after the ttl');
        // The Link comes back after the ttl, before any sweep: the job is refused, never sent without its copy to a Link
        // that reads only that.
        t.clock.offset = end - Date.now() + 1;
        try {
            await b.connect();
            await poll(async () => (await row(j.id)).state === 'failed');
        } finally { t.clock.offset = 0; }
        assert.strictEqual((await row(j.id)).fault_code, 'bot.input_gone');
        assert.strictEqual(b.got.filter((x) => x.id === j.id).length, 0, 'not sent');
        const after = await row(j.id);
        assert.ok(!after.whole.includes(b64.slice(0, 64)), 'no sound in the row');
        assert.strictEqual(await input(j.id), null, 'the refusal took the copy');

        // A job left queued with its copy (its Link never comes back): the sweep takes the copy at the ttl.
        const k = job({ audio: ref, audio_b64: b64, threads: 2 });
        assert.strictEqual((await dispatch(t.db, b.deviceId, k, { link: { sendToDevice: () => false }, project: PROJECT, subject: SUBJECT })).sent, false);
        const kEnd = Number((await row(k.id)).created_at) + k.ttl_ms;
        await store.sweepInputs(t.db, kEnd - 1);
        assert.ok(await input(k.id), 'kept until the ttl');
        await store.sweepInputs(t.db, kEnd);
        assert.strictEqual(await input(k.id), null, 'gone at the ttl, though the job is still queued');
        assert.strictEqual((await row(k.id)).state, 'queued');
        const sound = await t.db.one("SELECT count(*)::int AS n FROM run_jobs r WHERE r::text LIKE '%' || $1 || '%'", [b64.slice(0, 64)]);
        assert.strictEqual(sound.n, 0, 'and no row of run_jobs holds it');
    });

    await check('taken back after a busy refusal, on another device: sent whole, the row still holds no sound', async () => {
        const busy = await node();
        const free = await node();
        busy.busy = true;
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        await dispatch(t.db, busy.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT });
        await poll(async () => (await row(j.id)).state === 'failed');
        assert.ok(!(await row(j.id)).whole.includes(B64.slice(0, 64)), 'the nack dropped the copy');
        const again = await dispatch(t.db, free.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT });
        assert.strictEqual(again.sent, true);
        assert.strictEqual((await frameOf(free, j.id)).args.audio_b64, B64);
        const requeued = await row(j.id);
        assert.ok(!requeued.whole.includes(B64.slice(0, 64)), 'the requeued row holds no sound');
        assert.deepStrictEqual((await input(j.id)).inline, { audio_b64: B64 }, 'the requeue keeps the copy outside run_jobs until the new Link answers');
        assert.strictEqual(Number((await input(j.id)).expires_at), Number(requeued.created_at) + j.ttl_ms, 'still no longer than the job\'s ttl');
        await free.ack(j.id);
        const kept = await row(j.id);
        assert.ok(!kept.whole.includes(B64.slice(0, 64)), 'no sound in the row');
        assert.strictEqual(kept.node_id, free.deviceId);
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        assert.deepStrictEqual(kept.args_inline_ended, { audio_b64: shaOf(B64) }, 'the inline text is still known by its hash');
    });

    /** At `at` on the app's clock, run `fn`; the clock goes back after. */
    const at = async (when, fn) => { t.clock.offset = when - Date.now(); try { return await fn(); } finally { t.clock.offset = 0; } };
    const sentTo = (n, id) => n.got.filter((x) => x.id === id).length;

    await check('a busy refusal retried after the job\'s ttl, on an online device: refused bot.input_gone, nothing stored or sent', async () => {
        const busy = await node();
        const free = await node();
        busy.busy = true;
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        assert.strictEqual((await post(busy, j)).status, 201);
        await poll(async () => (await row(j.id)).state === 'failed');
        const end = Number((await row(j.id)).created_at) + j.ttl_ms;
        const r = await at(end, () => post(free, j));
        assert.strictEqual(r.status, 409, `${r.status} ${r.text.slice(0, 200)}`);
        assert.strictEqual(r.json.code, 'bot.input_gone');
        assert.ok(!r.text.includes(B64.slice(0, 64)), 'the answer carries no sound');
        assert.strictEqual(sentTo(free, j.id), 0, 'the online device never got the sound past its end');
        const kept = await row(j.id);
        assert.deepStrictEqual([kept.state, kept.fault_code, kept.node_id], ['failed', 'not_ready', busy.deviceId], 'not requeued');
        assert.strictEqual(await input(j.id), null, 'the copy was not written back');
        assert.ok(!kept.whole.includes(B64.slice(0, 64)), 'no sound in the row');
    });

    await check('a busy refusal retried after the job\'s ttl, on an offline device: refused, and no placement left for its reconnect', async () => {
        const busy = await node();
        const off = await node();
        busy.busy = true;
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        assert.strictEqual((await post(busy, j)).status, 201);
        await poll(async () => (await row(j.id)).state === 'failed');
        off.c.ws.close();
        await poll(() => !t.hub.isOnline(off.deviceId));
        const end = Number((await row(j.id)).created_at) + j.ttl_ms;
        const r = await at(end + 1, () => post(off, j));
        assert.strictEqual(r.status, 409, `${r.status} ${r.text.slice(0, 200)}`);
        assert.strictEqual(r.json.code, 'bot.input_gone');
        assert.strictEqual((await row(j.id)).node_id, busy.deviceId, 'nothing queued for the offline device');
        assert.strictEqual(await input(j.id), null);
        await off.connect();
        assert.strictEqual((await store.unacked(t.db, off.deviceId, Date.now())).filter((x) => x.id === j.id).length, 0, 'its reconnect has nothing to send or refuse');
        assert.strictEqual(sentTo(off, j.id), 0);
        // The store refuses the expired requeue itself, whoever calls it.
        const kept = require('../server/jobs/input-refs').rowForm(j);
        assert.strictEqual(await store.requeue(t.db, kept.job, off.deviceId, end, kept), null, 'not requeued at the end');
        assert.strictEqual(await input(j.id), null);
        assert.ok(await store.requeue(t.db, kept.job, off.deviceId, end - 1, kept), 'still requeued just before it');
    });

    await check('a repeat of a still-queued job after its ttl is not sent; a job the Link took is answered as before', async () => {
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        assert.strictEqual((await dispatch(t.db, a.deviceId, j, { link: { sendToDevice: () => false }, project: PROJECT, subject: SUBJECT })).sent, false);
        const end = Number((await row(j.id)).created_at) + j.ttl_ms;
        const r = await at(end, () => post(a, j));
        assert.strictEqual(r.status, 409, `${r.status} ${r.text.slice(0, 200)}`);
        assert.strictEqual(r.json.code, 'bot.input_gone');
        assert.strictEqual(sentTo(a, j.id), 0, 'never sent past its end');
        const before = await at(end - 5000, () => post(a, j));
        assert.strictEqual(before.status, 201, 'just before the end it still goes out whole');
        assert.strictEqual((await frameOf(a, j.id)).args.audio_b64, B64);
        await a.ack(j.id);
        const placed = await at(end + 1, () => post(a, j));
        assert.strictEqual(placed.status, 201, `a placed job repeated after its ttl is still the same job: ${placed.text.slice(0, 200)}`);
        assert.strictEqual(sentTo(a, j.id), 1, 'and nothing is sent for it');
    });

    await done(t);
})().catch((e) => { console.error(e); process.exit(1); });

async function poll(fn, ms = 20000) {
    const until = Date.now() + ms;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > until) throw new Error('condition not met in time');
        await new Promise((r) => setTimeout(r, 25));
    }
}
