'use strict';
/**
 * Bot's request analytics is the SDK's analytics.forService (its own tests cover the collector). This checks only
 * that Bot is wired right: counted before the routes with the mount in the route (also through the error handler and
 * the nested /resources routers), the forwarded caller as visitor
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
            const from = (ip) => ({ user: alex, headers: { 'X-Forwarded-For': ip, 'User-Agent': 'wiring-test/1' } });
            for (const ip of ['203.0.113.7', '203.0.113.7', '198.51.100.9']) {
                const r = await t.call('GET', `/api/v1/robots/${robot.id}`, from(ip));
                assert.strictEqual(r.status, 200);
            }
            await t.app.locals.traffic.stop();
            const hits = ingest.events.filter((e) => e.method === 'GET' && e.route === '/api/v1/robots/:id');
            assert.strictEqual(hits.length, 3, `got ${JSON.stringify(ingest.events.map((e) => `${e.method} ${e.route}`))}`);
            assert.strictEqual(hits[0].site, 'bot.test');
            assert.ok(hits.every((e) => e.visitor), 'a hashed visitor on every request');
            // The visitor is the forwarded caller, not the loopback peer every request arrives from: the same address
            // is one visitor, another address (same user agent, same socket peer) another.
            assert.strictEqual(hits[0].visitor, hits[1].visitor, 'one forwarded address, one visitor');
            assert.notStrictEqual(hits[0].visitor, hits[2].visitor, 'another forwarded address, another visitor');
            assert.ok(!/203\.0\.113\.7|198\.51\.100\.9/.test(JSON.stringify(ingest.events)), 'no raw address');
            assert.ok(t.network.tokenCalls.some((c) => c.client_id === 'bot' && c.scope === 'network.analytics.ingest'));
        } finally { await t.close(); }
    });

    await check('a refused queue join is counted at its mounted route, through the error handler', async () => {
        ingest.events.length = 0;
        const t = await boot({ env, appOpts: { env } });
        try {
            const alex = t.network.newUser('alex');
            const quinn = t.network.newUser('quinn');
            const { robot } = await t.robot(alex, { profile_id: 'looi' });
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/queue/join`, { user: quinn, body: {} });
            assert.strictEqual(r.status, 409);
            assert.match(r.text, /bot\.not_a_queue/);
            await t.app.locals.traffic.stop();
            const posts = ingest.events.filter((e) => e.method === 'POST' && e.status === 409);
            assert.deepStrictEqual(posts.map((e) => e.route), ['/api/v1/robots/:id/queue/:action']);
        } finally { await t.close(); }
    });

    await check('the nested resource routers are counted under /api/v1/resources and /api/v1/resources/control', async () => {
        ingest.events.length = 0;
        const t = await boot({ env, appOpts: { env } });
        try {
            const service = { cap: ['bot.resource.read', 'bot.resource.control'], sub: 'svc:services' };
            const lookup = await t.call('GET', '/api/v1/resources/ovrn:bot:robot:nope', service);
            assert.strictEqual(lookup.status, 404);
            const control = await t.call('POST', '/api/v1/resources/control', { ...service, body: {} });
            assert.strictEqual(control.status, 400);
            await t.app.locals.traffic.stop();
            const routes = ingest.events.map((e) => `${e.method} ${e.status} ${e.route}`);
            assert.ok(routes.includes('GET 404 /api/v1/resources/:ovrn'), JSON.stringify(routes));
            assert.ok(routes.includes('POST 400 /api/v1/resources/control'), JSON.stringify(routes));
            assert.ok(!routes.some((r) => r.includes(':mount')), JSON.stringify(routes));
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
