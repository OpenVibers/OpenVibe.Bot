'use strict';
/**
 * A migrated database for one test run: the SDK owns the PGlite snapshot and the native lease/roles/cleanup.
 * Bot's native owner must use the production migration wrapper: a blocking advisory-lock waiter can
 * deadlock with another schema's concurrent index build. The SDK's seed callback uses its dedicated owner role.
 */
const { createTestDb, pgAvailable } = require('openvibe-sdk/testing');
const { MIGRATIONS, migrateOwner } = require('../../server/db');

function testDb({ store = process.env.BOT_TEST_STORE || 'pglite', max = 4 } = {}) {
    const options = { service: 'bot', store, max };
    return createTestDb(store === 'pg'
        ? { ...options, seed: (owner) => migrateOwner(owner, { dir: MIGRATIONS }) }
        : { ...options, migrations: MIGRATIONS });
}

module.exports = { testDb, pgAvailable };
