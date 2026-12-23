'use strict';
/**
 * Bot's request analytics is the SDK's analytics.forService (its own tests cover the collector). This checks only
 * that Bot is wired right: counted before the routes with the mount in the route, the forwarded caller as visitor
 * (trust proxy), Bot's service token scoped network.analytics.ingest, nothing in a restore drill (BOT_DRILL=1), and
 * its stop is the last close step.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/app');
const { closeSteps } = require('../server/index');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');

/** A loopback ingest that answers 202 and keeps every event it got. */
function startIngest() {
    const events = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            try { events.push(...JSON.parse(body).events); } catch { /* not counted */ }
            res.writeHead(202).end();
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}/api/v1/analytics/ingest`, events,
        close: () => new Promise((r) => server.close(r)),
    })));
}

(async () => {
    const ingest = await startIngest();
    const env = { ANALYTICS_INGEST_URL: ingest.url, ANALYTICS_VISITOR_KEY: VISITOR_KEY };

    await check('a request is counted with its mounted route, the forwarded visitor and Bot\'s ingest token', async () => {
        const t = await boot({ env, appOpts: { env } });
        try {
            assert.ok(t.app.locals.traffic, 'the collector is mounted');
            const alex = t.network.newUser('alex');
            const { robot } = await t.robot(alex);
            const r = await t.call('GET', `/api/v1/robots/${robot.id}`, { user: alex, headers: { 'X-Forwarded-For': '203.0.113.7' } });
            assert.strictEqual(r.status, 200);
            await t.app.locals.traffic.stop();
            const hit = ingest.events.find((e) => e.method === 'GET' && e.route === '/api/v1/robots/:id');
            assert.ok(hit, `got ${JSON.stringify(ingest.events.map((e) => `${e.method} ${e.route}`))}`);
            assert.strictEqual(hit.site, 'bot.test');
            assert.ok(hit.visitor, 'a hashed visitor from the forwarded address');
            assert.ok(!JSON.stringify(ingest.events).includes('203.0.113.7'), 'no raw address');
            assert.ok(t.network.tokenCalls.some((c) => c.client_id === 'bot' && c.scope === 'network.analytics.ingest'));
        } finally { await t.close(); }
    });

    await check('a restore drill (BOT_DRILL=1) mounts nothing', async () => {
        const t = await boot({ env: { ...env, BOT_DRILL: '1' }, appOpts: { env } });
        try { assert.strictEqual(t.app.locals.traffic, null); } finally { await t.close(); }
    });

    await check('the analytics stop is the last close step', async () => {
        const order = [];
        const steps = closeSteps({
            telemetryRetention: null, telemetry: { stop: async () => { order.push('telemetry'); } },
            db: { close: async () => { order.push('db'); } }, valkey: { close: async () => { order.push('valkey'); } },
            traffic: { stop: async () => { order.push('traffic'); } },
        });
        for (const step of steps) await step();
        assert.deepStrictEqual(order, ['telemetry', 'db', 'valkey', 'traffic']);
        assert.doesNotThrow(() => closeSteps({ telemetry: { stop: async () => {} }, db: { close: async () => {} }, valkey: null, traffic: null }).at(-1)());
    });

    await ingest.close();
    done();
})();
