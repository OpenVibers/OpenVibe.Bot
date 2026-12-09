'use strict';
// The jobs that ran on a machine (plan 8.2, the Link hub, 12-09): GET /api/v1/machines/:id/jobs answers the machine's
// owner (themselves, or Network's hub naming them in X-OV-Subject) with their own jobs of the last 30 days, newest first,
// and only a count of other people's (a machine lent with shared_jobs): never who or what. Anyone else gets 404.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const sam = t.network.newUser('sam');
    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'garage-pi' });
    const bound = await t.call('POST', '/api/v1/devices/bind', { token: t.network.signNode(principal) });
    assert.strictEqual(bound.status, 201, bound.text);
    const id = bound.json.device_id;
    const now = Date.now();
    let n = 0;
    const job = async (subject, state, { ago = 60_000, wall = 4200 } = {}) => {
        const jid = `job_01J8Z3V9Q6N1X2Y3Z4A5B6C${String(++n).padStart(3, '0')}`;
        await t.db.query(`INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, wall_ms, exit_reason, exit_code, created_at, updated_at, finished_at)
            VALUES ($1, $2, 'prj_x', $3, 'self', 'cpu.small', '{}'::jsonb, $4, $5, $6, $7, $8, $8, $9)`,
        [jid, id, subject, state, state === 'running' ? null : wall, state === 'failed' ? 'nonzero' : (state === 'succeeded' ? 'exited' : null), state === 'failed' ? 2 : (state === 'succeeded' ? 0 : null), now - ago, state === 'running' ? null : now - ago + wall]);
        return jid;
    };
    const older = await job(`user:${alex.subject}`, 'succeeded', { ago: 3_600_000 });
    const failed = await job(`user:${alex.subject}`, 'failed', { ago: 600_000 });
    const running = await job(`user:${alex.subject}`, 'running', { ago: 5_000 });
    await job(`user:${alex.subject}`, 'succeeded', { ago: 40 * 86_400_000 });   // past the 30 days
    await job(`user:${sam.subject}`, 'succeeded');
    await job(`user:${sam.subject}`, 'failed');

    await check("the owner sees their own jobs, newest first, and only a count of other people's", async () => {
        const r = await t.call('GET', `/api/v1/machines/${id}/jobs`, { user: alex });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.jobs.map((j) => j.id), [running, failed, older], 'their three of the last 30 days');
        const f = r.json.jobs.find((j) => j.id === failed);
        assert.deepStrictEqual([f.state, f.class, f.wall_ms, f.exit_code, f.exit_reason], ['failed', 'cpu.small', 4200, 2, 'nonzero']);
        assert.ok(f.created_at && f.finished_at, 'times as ISO strings');
        assert.strictEqual(r.json.others, 2, "sam's two, counted");
        assert.ok(!JSON.stringify(r.json).includes(sam.subject), 'never who');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    });

    await check("Network's hub reads it for the owner it names", async () => {
        const r = await t.call('GET', `/api/v1/machines/${id}/jobs`, { sub: 'svc:network', cap: ['bot.machine.manage'], headers: { 'X-OV-Subject': alex.subject } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.jobs.length, 3);
    });

    await check('anyone else gets 404: not even that the machine exists', async () => {
        const r = await t.call('GET', `/api/v1/machines/${id}/jobs`, { user: sam });
        assert.strictEqual(r.status, 404, r.text);
        const hub = await t.call('GET', `/api/v1/machines/${id}/jobs`, { sub: 'svc:network', cap: ['bot.machine.manage'], headers: { 'X-OV-Subject': sam.subject } });
        assert.strictEqual(hub.status, 404, hub.text);
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
