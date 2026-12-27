'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { testDb } = require('./helpers/db');
const { createDomain } = require('../server/domain');

(async () => {
    const store = await testDb();
    try {
        const { db } = store;
        const sql = fs.readFileSync(path.join(__dirname, '../scripts/link-browser-profile-folders.sql'), 'utf8');
        const report = () => db.maybe(sql);
        const add = (id, kind = 'server', node = true) => db.maybe(
            'INSERT INTO devices (id, kind, node_principal, created_at, updated_at) VALUES ($1,$2,$3,now(),now()) RETURNING id',
            [id, kind, node ? 'fixture:' + id : null]);
        const { devices } = createDomain({ db, config: {} });
        const declare = (id, value) => devices.updateDeclared(id, { capabilities: { computer: { browser: { profile_folder: value } } } });
        const expected = (total, old, platform, configured, unknown, old_pct_of_reported) =>
            ({ total, old, platform, configured, unknown, old_pct_of_reported });
        assert.deepEqual(await report(), expected(0, 0, 0, 0, 0, null));
        for (const id of ['a','b','missing','invalid']) await add(id);
        await add('legacy', 'bridge', false);
        await add('phone', 'phone');
        await add('connector', 'server', false);
        await declare('a', 'old');
        await declare('a', 'old'); // repeated status, still one Link
        await declare('b', 'platform');
        await declare('legacy', 'configured');
        await declare('invalid', 'not-a-rollout-label');
        await declare('phone', 'old');
        assert.deepEqual(await report(), expected(5, 1, 1, 1, 2, 33.33));
        await devices.updateDeclared('a', { agent_version: 'fixture' }); // omission is not a fresh declaration
        assert.deepEqual(await report(), expected(5, 1, 1, 1, 2, 33.33));
        await declare('a', 'platform');
        await db.maybe('UPDATE devices SET revoked_at=now() WHERE id=$1 RETURNING id', ['legacy']);
        assert.deepEqual(await report(), expected(4, 0, 2, 0, 2, 0));
        await devices.updateDeclared('a', { capabilities: {} }); // replacement, no stale bucket
        await declare('b', null);
        assert.deepEqual(await report(), expected(4, 0, 0, 0, 4, null));
        console.log('PASS link browser profile folder counts, replacement and unknown denominator');
    } finally { await store.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
