'use strict';
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS, migrateOwner } = require('../server/db');

const quiet = { log() {}, warn() {}, error() {} };
const options = { dir: MIGRATIONS, log: quiet, windowDays: 0 };
const LOCK = 'SELECT pg_try_advisory_lock($1) AS locked';
const UNLOCK = 'SELECT pg_advisory_unlock($1)';
const indexed = (sql) => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS run_jobs_args_due');
const deferred = () => { let resolve; const promise = new Promise((ok) => { resolve = ok; }); return { promise, resolve }; };

// Run the actual pinned SDK migrator with a fake owner session. No database connection or DDL is executed.
function fakeOwner(wire) {
    const db = createDb({ url: 'postgresql://fixture@127.0.0.1:1/fixture', service: 'bot-lock-fixture', max: 1, log: quiet });
    const session = {};
    const seen = [];
    db._adapter.acquire = async () => session;
    db._adapter.release = (conn) => { assert.equal(conn, session); seen.push({ sql: 'release', values: [] }); };
    const run = db._adapter.run = async (conn, sql, values) => {
        assert.equal(conn, session, 'lock, migration and release use the dedicated owner session');
        assert.notEqual(sql, 'SELECT pg_advisory_lock($1)', 'a waiter must not open a blocking statement');
        seen.push({ sql, values });
        return await wire(session, sql, values) ?? { rows: [] };
    };
    return { db, seen, run, close: () => db.close() };
}

async function main() {
    let held = null;
    const indexStarted = deferred(), finishIndex = deferred(), secondBackoff = deferred(), retry = deferred();
    const wire = async (session, sql) => {
        if (sql === LOCK) {
            if (held) return { rows: [{ locked: false }] };
            held = session;
            return { rows: [{ locked: true }] };
        }
        if (sql === UNLOCK) { assert.equal(held, session); held = null; }
    };
    const a = fakeOwner(async (session, sql) => {
        if (indexed(sql)) { indexStarted.resolve(); await finishIndex.promise; }
        return wire(session, sql);
    });
    const b = fakeOwner(wire);
    try {
        const first = migrateOwner(a.db, options);
        // The old code rejects at the blocking statement before ever reaching the index; fail rather than hang.
        await Promise.race([first.then(() => { throw new Error('the index did not run'); }), indexStarted.promise]);
        const second = migrateOwner(b.db, options, { sleep: () => { secondBackoff.resolve(); return retry.promise; } });
        await Promise.race([second.then(() => { throw new Error('a second owner ran before the index finished'); }), secondBackoff.promise]);
        assert.deepEqual(b.seen.map(x => x.sql), [LOCK], 'the contention attempt has returned without issuing DDL');
        finishIndex.resolve();
        await first;
        retry.resolve();
        await second;
        assert.equal(held, null);
        for (const f of [a, b]) {
            assert.ok(f.seen.some((x) => indexed(x.sql)), 'the index still builds concurrently');
            assert.deepEqual(f.seen.find(x => x.sql === LOCK).values, f.seen.find(x => x.sql === UNLOCK).values);
            assert.equal(f.seen.at(-1).sql, 'release');
            assert.equal(f.db._adapter.run, f.run, 'the temporary owner wrapper is gone');
        }
    } finally {
        finishIndex.resolve();
        retry.resolve();
        await Promise.all([a.close(), b.close()]);
    }

    let now = 0;
    const blocked = fakeOwner((_conn, sql) => sql === LOCK ? { rows: [{ locked: false }] } : undefined);
    try {
        await assert.rejects(migrateOwner(blocked.db, options, { now: () => now, sleep: async () => { now += 120_000; } }), /Timed out waiting/);
        assert.deepEqual(blocked.seen.map(x => x.sql), [LOCK, 'release'], 'timeout runs no migrations or unlock on a lock it never owned');
        assert.equal(blocked.db._adapter.run, blocked.run);
    } finally { await blocked.close(); }

    const broken = fakeOwner((_conn, sql) => {
        if (sql === LOCK) return { rows: [{ locked: true }] };
        if (indexed(sql)) throw new Error('fixture index failed');
    });
    try {
        await assert.rejects(migrateOwner(broken.db, options), /fixture index failed/);
        assert.deepEqual(broken.seen.slice(-2).map(x => x.sql), [UNLOCK, 'release'], 'SDK unlocks after a migration error');
        assert.equal(broken.db._adapter.run, broken.run);
    } finally { await broken.close(); }

    const pglite = { store: 'pglite', migrate: async (seen) => { assert.equal(seen, options); return 'embedded'; } };
    assert.equal(await migrateOwner(pglite, options), 'embedded');
    console.log('ok - actual SDK migration: contention, clean release, timeout, failure, PGlite');

    if (process.env.BOT_TEST_STORE === 'pg') {
        const { testDb } = require('./helpers/db');
        const results = await Promise.allSettled(Array.from({ length: 3 }, () => testDb()));
        const fixtures = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
        try {
            for (const r of results) if (r.status === 'rejected') throw r.reason;
            assert.equal(new Set(fixtures.map((f) => f.schema)).size, 3);
            for (const f of fixtures) {
                assert.equal(await f.db.value('SELECT current_schema()'), f.schema);
                assert.equal(await f.db.value("SELECT to_regclass('run_jobs_args_due') IS NOT NULL"), true);
            }
        } finally {
            await Promise.all(fixtures.map((f) => f.close()));
        }
        console.log('ok - three simultaneous SDK-owned native fixtures and their concurrent indexes');
    }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
