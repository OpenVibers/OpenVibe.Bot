'use strict';
// Official and community machines (the owner, 2026-12-13: "official vs community … only owner rank should be able to mark
// a node official … make our current ones official"). A machine that serves other people is placed as first-party only
// when the owner rank marked it official; every other one is community. GET /api/v1/nodes lists them for anyone: an
// official one by name, a community one never with its owner, its name or its addresses.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0' } });
    const owner = t.network.newUser('alex');
    const admin = t.network.newUser('adam');
    const lender = t.network.newUser('lena');
    const at = new Date().toISOString();
    const specs = { cpu: { cores: 4, threads: 8, model: 'Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz' }, memory_mb: 15872, gpus: [{ vendor: 'AMD', model: 'FirePro W4100' }],
        lan: ['10.0.0.215'], arch: 'x64', os_name: 'Ubuntu', disk_total_gb: 450 };
    const add = async (id, name, who, flags) => t.db.query(
        `INSERT INTO devices (id, name, kind, credential_hash, owner_subject, created_at, updated_at, specs, shared_desks, shared_desktops, shared_jobs, capabilities)
         VALUES ($1,$2,'onboard',$3,$4,$5,$5,$6::jsonb,$7,$8,$9,$10::jsonb)`,
        [id, name, `hash-${id}`, who.subject, at, JSON.stringify(specs), !!flags.desks, false, !!flags.jobs,
            JSON.stringify({ worker: { runtime_classes: ['code'], serve_others: true } })]);
    const ours = ids.newId('device'), theirs = ids.newId('device'), privateOne = ids.newId('device');
    await add(ours, 'ov-node-01', owner, { desks: true, jobs: true });
    await add(theirs, "lena's gaming pc", lender, { jobs: true });
    await add(privateOne, 'not shared', lender, {});
    const ownerToken = t.network.signUser(owner, { role: 'admin', is_owner: true });
    const adminToken = t.network.signUser(admin, { role: 'admin' });

    await check('only the owner rank marks a machine official', async () => {
        const anon = await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: null, body: { official: true } });
        assert.ok([401, 403].includes(anon.status), String(anon.status));
        const byAdmin = await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: adminToken, body: { official: true } });
        assert.deepStrictEqual([byAdmin.status, byAdmin.json.code], [403, 'bot.owner_only']);
        const byLender = await t.call('PUT', `/api/v1/machines/${theirs}/official`, { user: lender, body: { official: true } });
        assert.deepStrictEqual([byLender.status, byLender.json.code], [403, 'bot.owner_only'], 'not even for their own machine');
        assert.strictEqual((await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: ownerToken, body: { official: 'yes' } })).status, 422);
        const marked = await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: ownerToken, body: { official: true } });
        assert.strictEqual(marked.status, 200, marked.text);
        assert.deepStrictEqual([marked.json.official, marked.json.official_by], [true, owner.subject]);
    });

    await check('placement trust follows the mark, not the owner\'s account', async () => {
        const built = await t.app.locals.offers.build();
        const trust = (id) => (built.find((o) => o.offer_id === `jobs:${id}`) || {}).trust;
        assert.strictEqual(trust(ours), 'first-party');
        assert.strictEqual(trust(theirs), 'community');
        await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: ownerToken, body: { official: false } });
        assert.strictEqual(((await t.app.locals.offers.build()).find((o) => o.offer_id === `jobs:${ours}`) || {}).trust, 'community', 'unmarked: community');
        await t.call('PUT', `/api/v1/machines/${ours}/official`, { token: ownerToken, body: { official: true } });
    });

    await check('the public list: official by name, community without a name, owner or address', async () => {
        const r = await t.call('GET', '/api/v1/nodes', { token: null });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.counts, { official: 1, community: 1, online_official: 0, online_community: 0 });
        const [a, b] = r.json.nodes;
        assert.deepStrictEqual([a.id, a.name, a.official, a.lends], [ours, 'ov-node-01', true, ['browser desks', 'jobs']]);
        assert.deepStrictEqual([a.specs.cores, a.specs.threads, a.specs.memory_gb, a.specs.gpus], [4, 8, 15.5, ['AMD FirePro W4100']]);
        assert.deepStrictEqual([b.name, b.official, b.id.startsWith('community-')], ['Community machine', false, true]);
        const text = r.text;
        assert.ok(!text.includes('lena') && !text.includes(lender.subject) && !text.includes(theirs) && !text.includes('10.0.0.215'), 'nothing about the person or the network');
        assert.ok(!text.includes('not shared'), 'a machine that lends nothing is not listed');
    });

    await done(t);
})();
