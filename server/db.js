'use strict';

/**
 * Bot's own PostgreSQL database (ADR-035), through openvibe-sdk/db: async, pooled, one dialect.
 *
 * The schema is migrations/NNNN_*.sql, applied at boot by migrate() on the owner's direct connection
 * (DATABASE_DIRECT_URL); the service then serves on the pooled runtime role (DATABASE_URL, PgBouncer in
 * transaction mode). Bot is new: migrations/0001_bot.sql is written as the final schema, no window.
 *
 *   robots, devices, pairing_codes, robot_operators, command_audit, robot_profiles, robot_queue
 *     the product tables (ADR-043)
 *   bot_event_outbox   the openvibe-sdk transactional outbox (bot.* events)
 *
 *   openDb(config)             the serving handle: DATABASE_URL; in development without it, an
 *                              embedded PGlite database in data/pglite (one process)
 *   migrate(config, {serving}) apply migrations/ with the owner role, then close that connection
 */
const fs = require('fs');
const path = require('path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const DEV_PGLITE = path.join(__dirname, '..', 'data', 'pglite');

function openDb(config, { registry, log = console } = {}) {
    if (!config.db.url && !config.isProduction) {
        log.warn(`[Bot] DATABASE_URL unset: embedded PGlite database in ${DEV_PGLITE} (development only, one process)`);
        fs.mkdirSync(DEV_PGLITE, { recursive: true });
        return createDb({ pglite: DEV_PGLITE, service: 'bot', registry, log });
    }
    return createDb({ url: config.db.url, service: 'bot', registry, log });
}

const LOCK_WAIT_MS = 120_000;
const LOCK_RETRY_MS = 100;
const migrating = new WeakSet();

/**
 * Use the SDK migrator's same advisory key and dedicated owner session, but don't leave a blocking SQL
 * statement open while waiting: CREATE INDEX CONCURRENTLY can be waiting for that very transaction.
 * Only the pinned SDK's lock acquisition on this owner-only handle is changed; release, migration
 * bookkeeping and ordinary SQL all remain the SDK's. The exact adapter handshake is covered by a test.
 */
async function migrateOwner(db, options, { now = () => performance.now(), sleep = delay } = {}) {
    if (db.store !== 'postgresql') return db.migrate(options);
    const adapter = db._adapter;
    if (!adapter || typeof adapter.run !== 'function') throw new Error('Bot migration needs the SDK PostgreSQL owner adapter');
    if (migrating.has(adapter)) throw new Error('Bot migration already uses this owner connection');
    const run = adapter.run;
    migrating.add(adapter);
    adapter.run = async (conn, sql, values) => {
        if (sql !== 'SELECT pg_advisory_lock($1)') return run.call(adapter, conn, sql, values);
        const deadline = now() + LOCK_WAIT_MS;
        while (now() < deadline) {
            const result = await run.call(adapter, conn, 'SELECT pg_try_advisory_lock($1) AS locked', values);
            const locked = result?.rows?.[0]?.locked;
            if (locked === true) return result;
            if (locked !== false) throw new Error('Bot migration lock did not return a boolean');
            await sleep(Math.min(LOCK_RETRY_MS, Math.max(0, deadline - now())));
        }
        throw new Error('Timed out waiting for the Bot migration lock');
    };
    try { return await db.migrate(options); } finally { adapter.run = run; migrating.delete(adapter); }
}

/** Apply pending migrations; several processes starting together are serialised by the SDK's lock. */
async function migrate(config, { serving = null, log = console } = {}) {
    if (serving && serving.store === 'pglite') return serving.migrate({ dir: MIGRATIONS, log });
    if (!config.db.directUrl) throw new Error('DATABASE_DIRECT_URL is not set: migrations run with the owner role on a direct connection');
    const owner = createDb({ url: config.db.directUrl, service: 'bot-migrate', max: 1, log });
    try { return await migrateOwner(owner, { dir: MIGRATIONS, log }); } finally { await owner.close(); }
}

module.exports = { openDb, migrate, migrateOwner, MIGRATIONS };
