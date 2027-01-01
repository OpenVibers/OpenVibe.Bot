'use strict';
// Every node offer Bot reports to Network says whose jobs may use the machine's internet connection (network_for,
// platform.resource-offer@1 1.2.0): 'owner' (the default) or 'everyone', as the machine's owner chose it. Turning the
// switch either way reports the set again at once, so a placer sees it without waiting for the minute's report.
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const reports = [];
    const reporter = { report: async (offers) => { reports.push(offers); return { source: 'bot', offers: offers.length, marked_down: 0 }; } };
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '30000' }, appOpts: { offerReporter: reporter } });
    const alex = t.network.newUser('alex');
    const offers = t.app.locals.offers;
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(50); } return null; };
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });

    // One machine of alex's that gives all three node offers: its own jobs, its jobs lent to others and a lent desk.
    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'at home' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
    c.send(frame('status', { capabilities: {
        worker: { capabilities: ['worker:code'], runtime_classes: ['code'], max_jobs: 2, serve_others: true },
        computer: { desk: { level: 'trusted', input: true, screen: true, max_desks: 2, kinds: ['browser'], isolation: 'sandbox' } },
    } }));
    await poll(async () => { const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [deviceId]); return d && d.capabilities.worker; });
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, 100);
    c.ws.on('close', () => clearInterval(beat));
    await t.domain.machines.setSharedJobs(deviceId, true);
    await t.domain.machines.setSharedDesks(deviceId, true);

    const IDS = [`desk:${deviceId}`, `jobs:${deviceId}`, `node:${deviceId}`];
    const theirs = (set) => set.filter((o) => o.node_id === deviceId).sort((a, b) => a.offer_id.localeCompare(b.offer_id));
    const says = (set) => theirs(set).map((o) => [o.offer_id, o.network_for]);
    const all = (value) => IDS.map((id) => [id, value]);
    const setFor = (value) => t.call('POST', `/api/v1/machines/${deviceId}/network-for`, { user: alex, body: { network_for: value } });

    await check('a machine without the field: every offer of it reads owner', async () => {
        assert.strictEqual((await t.db.maybe('SELECT network_for FROM devices WHERE id = $1', [deviceId])).network_for, null, 'nobody set anything');
        assert.deepStrictEqual(says(await offers.build()), all('owner'));
    });

    await check('an offer with each value matches the contract', async () => {
        for (const value of ['owner', 'everyone']) {
            await t.db.query('UPDATE devices SET network_for = $2 WHERE id = $1', [deviceId, value]);
            const built = theirs(await offers.build());
            assert.deepStrictEqual(built.map((o) => [o.offer_id, o.network_for]), all(value));
            for (const o of built) assert.ok(validate('platform.resource-offer@1', o).valid, `${o.offer_id} with ${value}`);
        }
        await t.db.query('UPDATE devices SET network_for = NULL WHERE id = $1', [deviceId]);
    });

    await check('turning the switch either way reports the offers again at once', async () => {
        offers.start();
        try {
            assert.ok(await poll(() => reports.length && String(says(reports.at(-1))) === String(all('owner'))), 'the first report says owner');
            for (const value of ['everyone', 'owner']) {
                const before = reports.length;
                const r = await setFor(value);
                assert.strictEqual(r.status, 200, r.text);
                const seen = await poll(() => reports.slice(before).find((set) => String(says(set)) === String(all(value))));
                assert.ok(seen, `a report saying ${value} follows the switch, not the minute's report: ${JSON.stringify(reports.slice(before).map(says))}`);
            }
        } finally { offers.stop(); }
    });

    c.close();
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
