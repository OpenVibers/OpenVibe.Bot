'use strict';
// Delayed device observations may fill in timestamps, but only job_exit can correct a finished job's outcome.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const store = require('../server/jobs/store');
    const owner = t.network.newUser('owner');
    const node = t.network.addNode({ owner: owner.subject, ref: `worker:${owner.subject}`, name: 'lifecycle-worker' });
    const bound = await t.call('POST', '/api/v1/devices/bind', { token: t.network.signNode(node) });
    assert.strictEqual(bound.status, 201, bound.text);
    const at = Date.now();
    const make = async () => {
        const job = { id: `job_${ids.ulid()}`, class: 'function', limits: { wall_ms: 1000 }, ttl_ms: 60000 };
        await store.put(t.db, { job, nodeId: bound.json.device_id, at: at - 700000 });
        return job.id;
    };

    await check('a late start preserves a lost job outcome and its first start timestamp', async () => {
        const id = await make();
        await store.markPlaced(t.db, id, at - 700000);
        assert.strictEqual(await store.endLost(t.db, at), 1);
        await store.markStarted(t.db, id, at - 699000, at + 1);
        await store.markStarted(t.db, id, at - 698000, at + 2);
        const row = await store.get(t.db, id);
        assert.deepStrictEqual([row.state, row.fault_code, Number(row.finished_at), Number(row.started_ms)],
            ['failed', 'bot.job_lost', at, at - 699000]);
    });

    await check('a late start preserves a cancelled lost job outcome', async () => {
        const id = await make();
        await store.markStarted(t.db, id, at - 700000, at - 700000);
        await store.requestCancel(t.db, id, at - 1);
        await store.endLost(t.db, at);
        await store.markStarted(t.db, id, at - 700000, at + 1);
        assert.strictEqual((await store.get(t.db, id)).state, 'cancelled');
    });

    await check('a late start preserves a refused job outcome', async () => {
        const id = await make();
        await store.markRefused(t.db, id, 'node.not_ready', at);
        await store.markStarted(t.db, id, at - 1, at + 1);
        const row = await store.get(t.db, id);
        assert.deepStrictEqual([row.state, row.fault_code, Number(row.finished_at)], ['failed', 'node.not_ready', at]);
    });

    await check('a start crossing a cancel still runs until the device confirms its exit', async () => {
        const id = await make();
        await store.requestCancel(t.db, id, at);
        await store.markStarted(t.db, id, at, at + 1);
        const row = await store.get(t.db, id);
        assert.deepStrictEqual([row.state, row.cancel_requested, row.finished_at], ['running', true, null]);
    });

    await check('an authoritative exit can still correct a lost job, and later starts cannot revive it', async () => {
        const id = await make();
        await store.markPlaced(t.db, id, at - 700000);
        await store.endLost(t.db, at);
        await store.finish(t.db, id, { reason: 'exited', code: 0, result: null, wallMs: 1000, startedMs: at - 700000, at: at + 1 });
        await store.markStarted(t.db, id, at, at + 2);
        const row = await store.get(t.db, id);
        assert.deepStrictEqual([row.state, row.exit_reason, row.exit_code, Number(row.started_ms)],
            ['succeeded', 'exited', 0, at - 700000]);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
