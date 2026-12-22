'use strict';
/**
 * Server request analytics wiring (plan-analytics-1219 P1, Bot): with ANALYTICS_INGEST_URL unset the
 * collector builder returns null and nothing is mounted; configured, requests are counted with the
 * service token scoped network.analytics.ingest, visitors are salted hashes (never a raw address) and
 * no account is named; a half-configured env (ingest without a visitor key, or without the service
 * token's secret or Network URL) stays off with one warning instead of throwing at boot or dropping
 * every batch. Behind nginx the visitor is the forwarded caller (config.trustProxy hops), not the
 * proxy; the route is the full mounted template with constraints reduced to their names; and the
 * shutdown's analytics step is last and time-limited.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { createAnalyticsCollector, stopWithin } = require('../server/analytics');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const ACCESS_TOKEN = ['svc', 'tok', 'en-1'].join('-');
const CONFIG = { oauth: { clientId: 'bot', clientSecret: 'shh' }, network: { internalUrl: 'http://network.test' }, baseUrl: 'https://openvibe.bot', trustProxy: 1 };
const ENV = { ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY };
const silent = { warn() {}, log() {}, error() {} };

function fakeFetch(calls) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) {
            calls.tokens.push({ url: u, body: String(init.body || '') });
            return new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        calls.ingest.push({
            url: u,
            auth: init.headers && typeof init.headers.get === 'function' ? init.headers.get('authorization') : (init.headers || {}).authorization,
            body: JSON.parse(String(init.body || '{}')),
        });
        return new Response(null, { status: 202 });
    };
}

function builder(over = {}) {
    return createAnalyticsCollector({ config: CONFIG, log: silent, ...over });
}

async function get(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
}

/** Serve `app` (with the collector first), make the requests, and return every event the ingest got. */
async function eventsFor(collector, calls, mount, requests) {
    const app = express();
    app.use(collector);
    mount(app);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
        for (const [p, headers] of requests) await get(server.address().port, p, headers);
        await collector.flush();
        await collector.stop();
    } finally { server.close(); }
    return calls.ingest.flatMap((c) => c.body.events);
}

async function forwardedVisitors() {
    // Every request reaches Bot from nginx on 127.0.0.1 with the same browser: only the forwarded address tells
    // two people apart.
    const UA = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0';
    const run = async (config) => {
        const calls = { tokens: [], ingest: [] };
        const collector = createAnalyticsCollector({ config, log: silent, env: ENV, fetchImpl: fakeFetch(calls) });
        return eventsFor(collector, calls, (app) => app.get('/robots', (_req, res) => res.send('ok')), [
            ['/robots', { 'user-agent': UA, 'x-forwarded-for': '203.0.113.7' }],
            ['/robots', { 'user-agent': UA, 'x-forwarded-for': '198.51.100.9' }],
            ['/robots', { 'user-agent': UA, 'x-forwarded-for': '203.0.113.7' }],
        ]);
    };
    const [a, b, c] = await run(CONFIG);
    assert.ok(a && b && c, 'three events');
    assert.notStrictEqual(a.visitor, b.visitor, 'two forwarded callers behind the same proxy are two visitors');
    assert.notStrictEqual(a.session, b.session, 'and two sessions');
    assert.strictEqual(a.visitor, c.visitor, 'the same forwarded caller is one visitor');
    assert.strictEqual(a.session, c.session, 'in one session');
    for (const e of [a, b, c]) {
        const text = JSON.stringify(e);
        assert.ok(!text.includes('203.0.113.7') && !text.includes('198.51.100.9'), 'no raw forwarded address in an event');
    }
    // No trusted hop (TRUST_PROXY=0): a forwarded header is the caller's own claim and is not believed.
    const [x, y] = await run({ ...CONFIG, trustProxy: 0 });
    assert.strictEqual(x.visitor, y.visitor, 'without a trusted proxy the forwarded header does not pick the visitor');
}

async function mountedRoutes() {
    const calls = { tokens: [], ingest: [] };
    const collector = createAnalyticsCollector({ config: CONFIG, log: silent, env: ENV, fetchImpl: fakeFetch(calls) });
    const events = await eventsFor(collector, calls, (app) => {
        const v1 = express.Router();
        v1.get('/robots/:id', (_req, res) => res.json({ ok: true }));
        v1.post('/robots/:id/queue/:action(join|leave)', (_req, res) => res.json({ ok: true }));
        v1.get('/robots/:id/fail', () => { throw Object.assign(new Error('nope'), { status: 404 }); });
        const inner = express.Router();
        inner.get('/:rid', (_req, res) => res.json({ ok: true }));
        v1.use('/resources', inner);
        app.use('/api/v1', v1);
        const auth = express.Router();
        auth.get('/login', (_req, res) => res.redirect('/'));
        auth.get('/', (_req, res) => res.send('auth'));
        app.use('/auth', auth);
        const byName = express.Router();
        byName.get('/x', (_req, res) => res.send('x'));
        app.use('/u/:name', byName);
        app.get('/stage-assets/:id([0-9a-f]{64}).:ext(png|webp)', (_req, res) => res.send('img'));
        app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: 'x' }));
    }, [
        ['/api/v1/robots/rob_secret1', {}],
        ['/api/v1/robots/rob_secret2/fail', {}],
        ['/api/v1/resources/res_secret3', {}],
        ['/auth/login', {}],
        ['/auth', {}],
        ['/u/usr_secret4/x', {}],
        [`/stage-assets/${'a'.repeat(64)}.png`, {}],
    ]);
    // http.get cannot POST: the queue route goes through the template function the collector uses.
    const { routeTemplate } = require('../server/analytics');
    assert.strictEqual(routeTemplate('/api/v1', '/robots/:id/queue/:action(join|leave)'), '/api/v1/robots/:id/queue/:action', 'a constrained route gets a plain template');
    assert.strictEqual(routeTemplate('/api/v1', '/robots/:id?'), '/api/v1/robots/:id', 'an optional parameter is named plainly');
    const routes = events.map((e) => e.route);
    assert.deepStrictEqual(routes, [
        '/api/v1/robots/:id',
        '/api/v1/robots/:id/fail',
        '/api/v1/resources/:rid',
        '/auth/login',
        '/auth',
        null,
        '/stage-assets/:id.:ext',
    ], `full route templates: ${JSON.stringify(routes)}`);
    assert.strictEqual(events[1].status, 404, 'an error answered by the app error handler keeps its mounted route');
    assert.ok(!/secret|aaaa/.test(JSON.stringify(events)), 'no real ID in any event');
}

async function queuePost() {
    const calls = { tokens: [], ingest: [] };
    const collector = createAnalyticsCollector({ config: CONFIG, log: silent, env: ENV, fetchImpl: fakeFetch(calls) });
    const app = express();
    app.use(collector);
    const v1 = express.Router();
    v1.post('/robots/:id/queue/:action(join|leave)', (_req, res) => res.json({ ok: true }));
    app.use('/api/v1', v1);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
        await new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/v1/robots/rob_secret5/queue/join', method: 'POST' }, (res) => {
                res.resume(); res.on('end', resolve);
            });
            req.on('error', reject);
            req.end();
        });
        await collector.flush();
        await collector.stop();
    } finally { server.close(); }
    const events = calls.ingest.flatMap((c) => c.body.events);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].route, '/api/v1/robots/:id/queue/:action', 'the queue route is recorded by its template');
    assert.strictEqual(events[0].method, 'POST');
}

function halfConfigured() {
    for (const [label, config] of [
        ['no OAuth secret', { ...CONFIG, oauth: { clientId: 'bot', clientSecret: '' } }],
        ['no Network internal URL', { ...CONFIG, network: { internalUrl: '' } }],
    ]) {
        const warns = [];
        const c = createAnalyticsCollector({ config, env: ENV, log: { warn: (m) => warns.push(String(m)), log() {}, error() {} } });
        assert.strictEqual(c, null, `${label}: no collector`);
        assert.strictEqual(warns.length, 1, `${label}: exactly one warning`);
    }
}

async function boundedStop() {
    // A collector whose stop never settles (a send stuck in flight) still lets the shutdown go on.
    const stuck = { stop: () => new Promise(() => {}) };
    const t0 = Date.now();
    await stopWithin(stuck, 30);
    assert.ok(Date.now() - t0 < 2000, 'stopWithin gives up at its limit');
    await stopWithin(null);
    await stopWithin({ stop: async () => { throw new Error('boom'); } }, 30);
    // server/index.js: the analytics step is not a drain-blocking stop step but the last close step, time-limited.
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    const stopList = src.slice(src.indexOf('stop: ['), src.indexOf('close: ['));
    const closeList = src.slice(src.indexOf('close: ['), src.indexOf('],', src.indexOf('close: [')));
    assert.ok(!/analytics/.test(stopList.replace(/\/\/.*$/gm, '')), 'analytics is not stopped before the drain');
    const steps = closeList.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('() =>') || l.startsWith('async () =>'));
    assert.strictEqual(steps[steps.length - 1], '() => stopWithin(analytics),', 'the analytics stop is the last close step, after telemetry, the DB and Valkey');
}

(async () => {
    const saved = { url: process.env.ANALYTICS_INGEST_URL, key: process.env.ANALYTICS_VISITOR_KEY };
    try {
        delete process.env.ANALYTICS_INGEST_URL;
        delete process.env.ANALYTICS_VISITOR_KEY;
        assert.strictEqual(builder(), null, 'no ingest URL: no collector');

        const warns = [];
        process.env.ANALYTICS_INGEST_URL = 'https://network.test/api/v1/analytics/ingest';
        assert.strictEqual(createAnalyticsCollector({ config: CONFIG, log: { warn: (m) => warns.push(String(m)), log() {}, error() {} } }), null, 'ingest without a visitor key: no collector');
        assert.ok(warns.length >= 1, 'the half-configured env is logged');

        process.env.ANALYTICS_VISITOR_KEY = VISITOR_KEY;
        const calls = { tokens: [], ingest: [] };
        const collector = builder({ fetchImpl: fakeFetch(calls) });
        assert.ok(collector, 'configured env: collector built');
        const app = express();
        app.use(collector);
        app.get('/robots/:id', (req, res) => res.send('ok'));
        const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        try {
            assert.strictEqual(await get(server.address().port, '/robots/rob_1'), 200);
            await collector.flush();
            await collector.stop();
        } finally { server.close(); }
        assert.strictEqual(calls.tokens.length, 1, 'one service token fetched');
        assert.ok(calls.tokens[0].body.includes('network.analytics.ingest'), `token scoped to ingest: ${calls.tokens[0].body}`);
        assert.strictEqual(calls.ingest.length, 1, 'one ingest batch');
        assert.strictEqual(calls.ingest[0].url, 'https://network.test/api/v1/analytics/ingest');
        assert.strictEqual(calls.ingest[0].auth, `Bearer ${ACCESS_TOKEN}`);
        const events = calls.ingest[0].body.events;
        assert.strictEqual(events.length, 1, 'one event in the batch');
        const [e] = events;
        assert.strictEqual(e.site, 'openvibe.bot', 'canonical host (the collector rejects short site names)');
        assert.strictEqual(e.route, '/robots/:id', 'route template, not the requested label');
        assert.strictEqual(e.method, 'GET');
        assert.strictEqual(e.status, 200);
        assert.match(e.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
        assert.strictEqual(e.account, null, 'no account named by the collector alone');
        assert.ok(!JSON.stringify(calls.ingest[0].body).includes('127.0.0.1'), 'no raw address in the batch');
        await forwardedVisitors();
        await mountedRoutes();
        await queuePost();
        halfConfigured();
        await boundedStop();
        console.log('analytics-collect: env-gated Bot collector sends one hashed, unaccounted event with its scoped token; unset or half-configured stays off; forwarded visitors, mounted routes, bounded stop');
    } finally {
        if (saved.url === undefined) delete process.env.ANALYTICS_INGEST_URL; else process.env.ANALYTICS_INGEST_URL = saved.url;
        if (saved.key === undefined) delete process.env.ANALYTICS_VISITOR_KEY; else process.env.ANALYTICS_VISITOR_KEY = saved.key;
    }
})().catch((e) => { console.error(e); process.exit(1); });
