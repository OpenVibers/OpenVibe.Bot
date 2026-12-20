'use strict';
/**
 * GET /api/v1/feed/public (openvibe-shared/feed-source): Bot's newest publicly listed robots for the
 * one feed, from domain.listListed (the /robots directory list). An unlisted robot never appears.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const SUBJECT = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';

(async () => {
    const t = await boot({ env: { BASE_URL: 'https://openvibe.bot' } });
    const at = new Date().toISOString();

    await check('feed/public: listed robot only, site envelope, actor, ETag/304', async () => {
        await t.db.query(`INSERT INTO robots (id, owner_subject, name, profile_id, profile_version, access_policy, limits, listed, listed_at, created_at, updated_at)
            VALUES ($1, $2, $3, $4, 1, 'queue', '{}', true, $5, $5, $5)`,
            ['rob_feedlisted1', SUBJECT, 'Feed Robot', 'test.profile', at]);
        await t.db.query(`INSERT INTO robots (id, owner_subject, name, profile_id, profile_version, access_policy, limits, listed, created_at, updated_at)
            VALUES ($1, $2, $3, $4, 1, 'private', '{}', false, $5, $5)`,
            ['rob_unlisted1', SUBJECT, 'Private Robot', 'test.profile', at]);

        const res = await fetch(`${t.base}/api/v1/feed/public`);
        assert.strictEqual(res.status, 200, `status ${res.status}`);
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=60');
        const etag = res.headers.get('etag');
        assert.ok(etag, 'ETag');
        const body = await res.json();
        assert.strictEqual(body.site, 'bot');
        assert.strictEqual(body.site_name, 'Bot');
        assert.ok(Array.isArray(body.items) && body.items.length > 0, 'items');
        assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at');

        const robot = body.items.find((i) => i.id === 'rob_feedlisted1');
        assert.ok(robot, 'listed robot is in the feed list');
        assert.strictEqual(robot.type, 'robot');
        assert.strictEqual(robot.kind, 'update');
        assert.strictEqual(robot.title, 'Feed Robot');
        assert.strictEqual(robot.url, 'https://openvibe.bot/r/rob_feedlisted1');
        assert.deepStrictEqual(robot.actor, { subject: SUBJECT });
        assert.ok(Number.isFinite(Date.parse(robot.at)), 'at parses');
        assert.ok(!body.items.some((i) => i.id === 'rob_unlisted1'), 'unlisted robot stays out');

        const again = await fetch(`${t.base}/api/v1/feed/public`, { headers: { 'If-None-Match': etag } });
        assert.strictEqual(again.status, 304);
        const stale = await fetch(`${t.base}/api/v1/feed/public`, { headers: { 'If-None-Match': '"stale"' } });
        assert.strictEqual(stale.status, 200);
    });

    await check('feed/public: ?limit= caps the list', async () => {
        const res = await fetch(`${t.base}/api/v1/feed/public?limit=1`);
        assert.strictEqual(res.status, 200);
        assert.strictEqual((await res.json()).items.length, 1);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
