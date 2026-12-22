'use strict';
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');

const quiet = { log() {}, warn() {}, error() {} };
const options = { dir: MIGRATIONS, log: quiet, windowDays: 0 };
const LOCK = 'SELECT pg_try_advisory_lock($1) AS ok';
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
    db._adapter.run = async (conn, sql, values) => {
        assert.equal(conn, session, 'lock, migration and release use the dedicated owner session');
        assert.notEqual(sql, 'SELECT pg_advisory_lock($1)', 'a waiter must not open a blocking statement');
        seen.push({ sql, values });
        return await wire(session, sql, values) ?? { rows: [] };
    };
    return { db, seen, close: () => db.close() };
}

async function main() {
    let held = null;
    const indexStarted = deferred(), finishIndex = deferred(), refused = deferred();
    const wire = async (session, sql) => {
        if (sql === LOCK) {
            if (held) { refused.resolve(); return { rows: [{ ok: false }] }; }
            held = session;
            return { rows: [{ ok: true }] };
        }
        if (sql === UNLOCK) { assert.equal(held, session); held = null; }
    };
    const a = fakeOwner(async (session, sql) => {
        if (indexed(sql)) { indexStarted.resolve(); await finishIndex.promise; }
        return wire(session, sql);
    });
    const b = fakeOwner(wire);
    try {
        const first = a.db.migrate(options);
        // The old code rejects at the blocking statement before ever reaching the index; fail rather than hang.
        await Promise.race([first.then(() => { throw new Error('the index did not run'); }), indexStarted.promise]);
        const second = b.db.migrate(options);
        await Promise.race([second.then(() => { throw new Error('a second owner ran before the index finished'); }), refused.promise]);
        assert.ok(b.seen.length && b.seen.every((x) => x.sql === LOCK), 'the waiting owner only asks for the lock, no DDL');
        finishIndex.resolve();
        await first;
        await second;
        assert.equal(held, null);
        for (const f of [a, b]) {
            assert.ok(f.seen.some((x) => indexed(x.sql)), 'the index still builds concurrently');
            assert.deepEqual(f.seen.find(x => x.sql === LOCK).values, f.seen.find(x => x.sql === UNLOCK).values);
            assert.equal(f.seen.at(-1).sql, 'release');
        }
    } finally {
        finishIndex.resolve();
        await Promise.all([a.close(), b.close()]);
    }

    const broken = fakeOwner((_conn, sql) => {
        if (sql === LOCK) return { rows: [{ ok: true }] };
        if (indexed(sql)) throw new Error('fixture index failed');
    });
    try {
        await assert.rejects(broken.db.migrate(options), /fixture index failed/);
        assert.deepEqual(broken.seen.slice(-2).map(x => x.sql), [UNLOCK, 'release'], 'SDK unlocks after a migration error');
    } finally { await broken.close(); }

    console.log('ok - actual SDK migration: contention, clean release, failure');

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
