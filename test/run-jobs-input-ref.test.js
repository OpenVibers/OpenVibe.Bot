'use strict';
// Caption system 3/4 (plan-captions-1223): a job may name its big input by reference, `args.audio = { ref, sha256,
// bytes, type }`, beside the old `args.audio_b64` for one release. Bot hands the worker the ref, and run_jobs never
// keeps the sound: a 10 s piece (~426 KB as base64) used to sit in every row. A Link that reads only `audio_b64` still
// gets it on the job's send; the row keeps the ref and the inline text's SHA-256 and size.
//   node test/run-jobs-input-ref.test.js
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PROJECT = `prj_${ids.ulid()}`;
const CAPS = { worker: { capabilities: ['worker:linux'], runtime_classes: ['linux'] } };
const SOUND = crypto.randomBytes(320 * 1024);   // a 10 s 16 kHz mono piece
const B64 = SOUND.toString('base64');
const REF = { ref: `jin_${ids.ulid()}`, sha256: crypto.createHash('sha256').update(SOUND).digest('hex'), bytes: SOUND.length, type: 'audio/wav' };

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const SUBJECT = `user:${alex.subject}`;
    const { dispatch } = require('../server/jobs/dispatch');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const asRun = { sub: 'svc:run', cap: ['bot.job.dispatch'] };
    const row = (id) => t.db.maybe('SELECT *, octet_length(r::text) AS row_bytes FROM run_jobs r WHERE id = $1', [id]);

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

    await check('a ref beside audio_b64: the worker gets both, the row keeps the ref and stays under 4 KB', async () => {
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        const r = await post(a, j);
        assert.strictEqual(r.status, 201, `${r.status} ${r.text.slice(0, 200)}`);
        const f = await frameOf(a, j.id);
        assert.strictEqual(f.args.audio_b64, B64, 'a Link that reads only audio_b64 still gets the sound');
        assert.deepStrictEqual(f.args.audio, REF, 'the worker gets the ref');
        const kept = await row(j.id);
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        assert.ok(!JSON.stringify(kept.job).includes(B64.slice(0, 64)), 'no sound in the row');
        assert.deepStrictEqual(kept.job.args, { audio: REF, threads: 4 });
        assert.deepStrictEqual(kept.args_ended, { audio_b64: { sha256: crypto.createHash('sha256').update(B64).digest('hex'), bytes: B64.length } });
        const shown = await t.call('GET', `/api/v1/jobs/${j.id}`, asRun);
        assert.strictEqual(shown.status, 200);
        assert.deepStrictEqual(shown.json.job.job.args, { audio: REF, threads: 4 });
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
            { audio: { ...REF, ref: 'https://evil.example/a.wav' } },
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

    await check('a ref and its type in the grammar Run accepts are taken: a media type with parameters, a 200-character ref', async () => {
        for (const audio of [
            { ...REF, type: 'audio/webm; codecs=opus' },
            { ...REF, type: 'audio/L16;rate=16000' },
            { ...REF, ref: `ji_${'a'.repeat(197)}` },
        ]) {
            const r = await post(a, job({ audio, audio_b64: B64 }));
            assert.strictEqual(r.status, 201, `${JSON.stringify(audio)}: ${r.status} ${r.text.slice(0, 200)}`);
        }
        for (const audio of [{ ...REF, ref: `ji_${'a'.repeat(198)}` }, { ...REF, ref: 'ji/../x' }, { ...REF, type: 'audio/wav; codecs' }]) {
            assert.strictEqual((await post(a, job({ audio }))).status, 422, JSON.stringify(audio));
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
        assert.deepStrictEqual(Object.keys(kept.args_ended || {}).sort(), ['audio_b64', 'note']);
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        const again = await post(a, j);
        assert.strictEqual(again.status, 201, `the same request again is still the same job: ${again.text.slice(0, 200)}`);
    });

    await check('a resend on a reconnect carries the ref only (the row has no sound to send)', async () => {
        const b = await node();
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        b.c.ws.close();
        await poll(() => !t.hub.isOnline(b.deviceId));
        await dispatch(t.db, b.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT });
        await b.connect();
        const f = await frameOf(b, j.id);
        assert.deepStrictEqual(f.args, { audio: REF, threads: 4 });
    });

    await check('taken back after a busy refusal, on another device: sent whole, the row still holds no sound', async () => {
        const busy = await node();
        const free = await node();
        busy.busy = true;
        const j = job({ audio: REF, audio_b64: B64, threads: 4 });
        await dispatch(t.db, busy.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT });
        await poll(async () => (await row(j.id)).state === 'failed');
        const again = await dispatch(t.db, free.deviceId, j, { link: t.hub, project: PROJECT, subject: SUBJECT });
        assert.strictEqual(again.sent, true);
        assert.strictEqual((await frameOf(free, j.id)).args.audio_b64, B64);
        const kept = await row(j.id);
        assert.strictEqual(kept.node_id, free.deviceId);
        assert.ok(kept.row_bytes < 4096, `the row is ${kept.row_bytes} bytes`);
        assert.ok(kept.args_ended && kept.args_ended.audio_b64, 'the inline text is still known by its hash');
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
