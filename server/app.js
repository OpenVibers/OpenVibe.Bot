'use strict';

/**
 * OpenVibe.Bot — devices, pairing and control for robots (ADR-043). Express app factory; server/index.js
 * listens, tests build their own instance.
 *
 *   GET  /api/health, /api/ready, /release.json, /metrics (direct loopback callers only)
 *   /api/v1/*    the API (service tokens + user tokens, see api/v1.js)
 *   /auth/*      Network SSO session for people (the control WS accepts the ov_token cookie)
 *   GET  /       the front page (web/home.js); /sitemap.xml, /robots.txt, /llms.txt, /llms-full.txt and
 *                /manifest.webmanifest (web/routes.js)
 *   GET  /terms, /privacy, /dmca   the legal pages (openvibe-shared/legal)
 *   /robots, /pair/:id, /panel/:id   the signed-in pages (web/routes.js); a `sim` robot is driven by the
 *                in-process simulator (sim/index.js), which server/index.js starts for existing ones at boot
 *
 * createApp({ config, db, valkey, registry, keys, hub, outbox, usage, nodes, openre, now, fetchImpl, log }) — everything
 * injectable. `db` is an openvibe-sdk/db handle with the schema migrated; `hub` the realtime WebSocket
 * hub (server/realtime.js), whose handleUpgrade the caller attaches to the HTTP server.
 */
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { http } = require('openvibe-contracts');
const { isLoopbackDirect } = require('openvibe-shared/metrics');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createKeyProvider, createUserAuth, createNodePrincipals, createIdentity, createOfferReporter, createNotifier, createLanes, createAiActivityConsent } = require('./network');
const { createOfferPublisher } = require('./jobs/offers');
const { createOpenRe } = require('./openre/client');
const { createBotOutbox } = require('./events/outbox');
const { createActivityProducer } = require('./events/ai-activity');
const { createUsageRelay } = require('./jobs/metering');
const { createAiMeter } = require('./ai-meter');
const { createDomain } = require('./domain');
const accountDataLib = require('./account-data');
const { createNetworkSender } = require('openvibe-sdk/account-data');
const { createRealtime } = require('./realtime');
const { createSimulator } = require('./sim');
const { createOnvif } = require('./onvif');
const { createApiAuth } = require('./api/auth');
const { v1Router } = require('./api/v1');
const { createClaims } = require('./claims');
const { createSetupKeys } = require('./setup-keys');
const { createJobs } = require('./jobs');
const { createActorLimits } = require('./api/actor-limits');
const { createSessionRoutes, viewerMiddleware } = require('./web/session');
const { createWebRoutes } = require('./web/routes');
const { HOME_CSP, renderNotFound } = require('./web/home');
const { createSubmissions } = require('./submissions');
const { createRoutines } = require('./routines');
const { createWebhooks } = require('./webhooks');
const { createWebhookPoster } = require('./net/webhook-post');
const { inputError, fail, userSubject } = require('./util');
const { createBotReadiness, registerBotGauges } = require('./observability');

const VERSION = require('../package.json').version;

/**
 * Where the route a request matched was mounted, for request analytics. An error leaves its router through next(err)
 * and Express puts req.baseUrl back to the app's (''), so the error handler's answer (a 409 from
 * /api/v1/robots/:id/queue/:action) would be counted as /robots/:id/queue/:action. Express sets req.route when it
 * dispatches to a route, while req.baseUrl is still that router's; this keeps the two together.
 */
const ROUTE_MOUNT = Symbol('bot.routeMount');
function keepRouteMount(req, _res, next) {
    let route = req.route;
    Object.defineProperty(req, 'route', {
        configurable: true, enumerable: true,
        get: () => route,
        set(value) { route = value; req[ROUTE_MOUNT] = req.baseUrl; },
    });
    next();
}
/** In the error handler: the matched route's own mount back, so the answer is counted where the route lives. */
function restoreRouteMount(req) {
    if (req.route && typeof req[ROUTE_MOUNT] === 'string') req.baseUrl = req[ROUTE_MOUNT];
}

function createApp(opts = {}) {
    const config = opts.config || loadConfig();
    const db = opts.db || openDb(config);
    const valkey = opts.valkey || null;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const log = opts.log || console;
    const now = opts.now || (() => Date.now());
    const keys = opts.keys || createKeyProvider(config, { fetchImpl, log });
    const userAuth = createUserAuth(config, keys);
    const outbox = opts.outbox || createBotOutbox({ db, config, fetchImpl: opts.eventsFetch, now, log });
    // Job usage readings → Billing (server/jobs/metering.js); started by server/index.js with the other jobs.
    const usage = opts.usage || createUsageRelay({ db, config, fetchImpl: opts.billingFetch || fetchImpl, now, log });
    // Bot's own client-credentials voice to Network's internal routes (grant-use audit, agent task answers). null
    // without a client secret: the relay still works and the ledger keeps the lines it already has.
    const networkSend = opts.networkSend || (config.oauth.clientSecret
        ? createNetworkSender({ networkInternalUrl: config.network.internalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl })
        : null);
    // The models on people's machines, into OpenVibe.AI's meter (server/ai-meter.js): off without OV_AI_INTERNAL_URL.
    const meter = opts.meter !== undefined ? opts.meter : createAiMeter({ config, fetchImpl, log });
    // "Your turn" notifications through Network (app bot); none without Bot's OAuth client, and a test passes its own.
    const notifier = opts.notifier !== undefined ? opts.notifier : (config.oauth.clientSecret ? createNotifier(config, { fetchImpl }) : null);
    // Made before the hub: the play-by-play names a person whose sign-in carried no name (a Live stream's Drive ticket).
    const identity = opts.identity || createIdentity(config, { fetchImpl });
    const hub = opts.hub || createRealtime({ config, keys, userAuth, log, now, networkSend, meter, notifier, identity });
    const nodes = opts.nodes || createNodePrincipals(config, { fetchImpl });
    const openre = opts.openre !== undefined ? opts.openre : createOpenRe(config, { fetchImpl });
    // Webhooks are made first: the domain writes their deliveries in the transaction that emits each event.
    const webhooks = createWebhooks({ db, post: createWebhookPoster({ userAgent: 'OpenVibe.Bot' }), now, log, tickMs: config.automation.webhookTickMs });
    let routines = null;
    let robotstreamer = null;
    // The fast lane's reads (Network's follows, Billing's subscriptions); a test passes its own.
    const lanes = opts.lanes !== undefined ? opts.lanes : (config.oauth.clientSecret ? createLanes(config, { fetchImpl, now }) : null);
    const domain = createDomain({ db, config, outbox, link: hub, nodes, openre, now, log, webhooks, lanes,
        onEvent: (type, robotId) => {
            if (type === 'bot.robot.online' && routines) routines.onOnline(robotId).catch((e) => log.warn(`[Bot] online routines: ${e.message}`));
            // RobotStreamer buttons listen while the robot is online (server/robotstreamer).
            if (type === 'bot.robot.online' && robotstreamer) robotstreamer.onOnline(robotId).catch((e) => log.warn(`[Bot] RobotStreamer: ${e.message}`));
            if (type === 'bot.robot.offline' && robotstreamer) robotstreamer.onOffline(robotId);
        } });
    routines = createRoutines({ db, domain, hub, now, log, tickMs: config.automation.routineTickMs });
    // People's own crowd mixers (plan §H2 stage 3): their saved code; the hub runs it (server/crowd/custom.js).
    domain.crowdMixers = require('./crowd/store').createMixerStore({ db, now });
    // The stage (server/stage): what a robot's owner puts on their stream, and its game, run here in QuickJS.
    domain.stage = require('./stage/store').createStageStore({ db, now });
    // The stage on tape (server/stage/tape.js): a running game's frames, kept so the stream's recordings play it too.
    const stageTape = opts.stageTape || require('./stage/tape').createStageTape({ db, now, log });
    const stageGames = opts.stageGames || require('./stage/games').createStageGames({ store: domain.stage, hub: hub.stageHub(), log, now, tape: stageTape });
    hub.bindStage(stageGames);
    // A robot's buttons on its RobotStreamer page (server/robotstreamer): off without BOT_ROBOTSTREAMER_KEY and in a drill.
    robotstreamer = opts.robotstreamer || require('./robotstreamer').createRobotStreamer({ config, db, domain, hub, stageGames, fetchImpl, now, log });
    // Stage games on OpenVibe.Design's gallery (server/stage/gallery.js): shared as their owner, taken onto a robot.
    const stageGallery = opts.stageGallery || require('./stage/gallery').createStageGallery({ config, fetchImpl, log });
    const submissions = createSubmissions({ db, config, now, log });
    // Devices that ask to be added (the installer with no code, /link): the approval makes the robot; once its device
    // has paired, what the owner asked for is turned on (server/claims.js).
    // A card made on /setup/sd-card carries a setup key: its claim is approved at once (server/setup-keys.js).
    const setupKeys = createSetupKeys({ db, now });
    const claims = createClaims({ db, domain, config, setupKeys, now, log });
    domain.pairing.onPaired((robotId) => claims.afterPair(robotId));
    hub.bindDomain(domain);
    // One jobs service for the device socket and the jobs API, so both see the same stdout rings.
    // AI at work (item 172, server/events/ai-activity.js): off unless BOT_AI_ACTIVITY is on; it asks Network for the people's
    // current choice at every counted exit, so without Network credentials (or the switch) nothing is ever counted.
    const aiActivityOn = Boolean(config.aiActivity && config.aiActivity.enabled);
    const aiActivityConsent = opts.aiActivityConsent !== undefined ? opts.aiActivityConsent
        : (aiActivityOn && config.oauth.clientSecret ? createAiActivityConsent(config, { fetchImpl }) : null);
    const activity = createActivityProducer({ outbox, consent: aiActivityConsent, enabled: aiActivityOn, log });
    const jobs = createJobs({ db: () => domain.db, hub, usage, log, now, activity });
    hub.bindJobs(jobs);
    // The worker offers of the machines connected here, reported to Network for Run's placement (server/jobs/offers.js);
    // started by server/index.js with the other jobs. Without Network credentials nothing is reported.
    const offerReporter = opts.offerReporter !== undefined ? opts.offerReporter
        : (config.oauth.clientSecret ? createOfferReporter(config, { fetchImpl }) : null);
    // A test that injects its own worker reporter gets no real Network client for AI offers unless it injects that too.
    const aiOfferReporter = opts.aiOfferReporter !== undefined ? opts.aiOfferReporter
        : (opts.offerReporter !== undefined ? null : (config.oauth.clientSecret ? require('./network').createAiOfferReporter(config, { fetchImpl }) : null));
    const offers = createOfferPublisher({ db, hub, reporter: offerReporter, aiReporter: aiOfferReporter, log, now,
        firstPartyOwners: (config.deskHosts && config.deskHosts.firstPartyOwners) || [] });
    domain.devices.onChange(() => offers.poke());
    const sim = opts.sim || createSimulator({ config, domain, hub, now, log });
    // Server-side ONVIF cameras (server/onvif): the same in-process attach as the simulator, but with a real
    // kind 'server' device row and an outbound ONVIF request per ptz command.
    const onvif = opts.onvif || createOnvif({ config, domain, hub, now, log, fetchImpl, env: opts.env });
    const apiAuth = createApiAuth({ config, keys, userAuth });
    const release = require('openvibe-shared/release').createRelease({ service: 'bot', root: path.join(__dirname, '..') });

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    // Request analytics (openvibe-sdk analytics.forService), before every route: Bot's requests counted at Network's
    // ingest, the route named with the prefix it is mounted at. Null, and nothing mounted, without ANALYTICS_INGEST_URL
    // or in a restore drill (BOT_DRILL=1); null with one log line without the credentials or ANALYTICS_VISITOR_KEY.
    const traffic = opts.traffic !== undefined ? opts.traffic : require('openvibe-sdk/analytics').forService({
        service: 'Bot', baseUrl: config.baseUrl, networkUrl: config.network.internalUrl,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        // The SDK names a prefix one router layer at a time: '/api/v1' on the app, then '/resources' and
        // '/resources/control' as the v1 router mounts them (server/api/v1.js). The full prefixes are its fallback.
        mounts: ['/api/v1', '/resources/control', '/resources', '/api/v1/resources/control', '/api/v1/resources', '/api', '/auth', '/shared'],
        drill: config.drill, env: opts.env || process.env, log, fetch: fetchImpl,
    });
    if (traffic) app.use(traffic, keepRouteMount);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('bot');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });

    const registry = opts.registry || require('openvibe-shared/metrics').createRegistry();
    const gauges = registerBotGauges(registry, { db, hub, now, log });
    app.get('/metrics', (req, res, next) => (isLoopbackDirect(req) ? gauges.refresh().then(() => next(), () => next()) : next()));
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'bot', release: release.release, registry });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()

    app.use(http.middleware());
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        // Cloudflare's edge adds its Web Analytics beacon to HTML pages: its script and its report are the only outside sources.
        res.setHeader('Content-Security-Policy', ["default-src 'self'", "script-src 'self' https://static.cloudflareinsights.com", "connect-src 'self' https://openvibe.chat https://cloudflareinsights.com",
            "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'"].join('; '));
        next();
    });
    app.use(cookieParser());

    // ── OpenVibe.Events → Bot (loopback only: nginx answers 404 for /internal/) ──
    // network.account.export_requested and network.account.deleted (ADR-033), answered by openvibe-sdk/account-data's
    // consumer over account-data.js. It reads the raw body itself (the v2 signature covers it) and refuses a request that
    // came through a proxy. The sender posts to Network's internal routes with Bot's own token.
    const accountData = accountDataLib.create({ domain, log });
    const accountSend = opts.accountSend || networkSend
        || (async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: Bot cannot answer account events'); });
    // network.link.revoked (a person's paired machine revoked on Network): its devices are revoked and a live session is
    // closed at once, instead of at the machine's next reauth deadline.
    const onEvent = async (ev) => {
        // network.link.access.revoked (Contracts 0.409.0): either owner ended a machine grant. Close every relay under
        // it at once, so neither machine can send under a token Network has already revoked.
        if (ev && ev.event_type === 'network.link.access.revoked') {
            const grantId = String((ev.payload && ev.payload.grant_id) || '');
            if (!/^grt_[A-Za-z0-9_-]{8,80}$/.test(grantId)) return 'applied';
            const closed = hub.revokeGrant(grantId);
            if (closed) log.log(`[Bot] grant ${grantId} revoked on Network: ${closed} relay(s) closed`);
            return 'applied';
        }
        if (ev && ev.event_type === 'network.link.revoked') {
            const principal = String((ev.payload && ev.payload.principal_id) || '');
            if (!/^lnk_[0-9A-HJKMNP-TV-Z]{26}$/.test(principal)) return 'applied';
            const revoked = await domain.devices.revokeByNode(principal);
            for (const d of revoked) hub.closeDevice(d.id, 'machine revoked on OpenVibe.Network');
            if (revoked.length) log.log(`[Bot] node ${principal} revoked on Network: ${revoked.length} device(s) revoked`);
        }
        return 'applied';
    };
    app.post('/internal/events', accountData.consumer({ secrets: config.events.secrets, send: accountSend, onEvent, log }));

    // ── OpenVibe.Live's stop reaches the robot (Agent Streams S7) ──
    // When an agent stream ends, Live sends the robot its own Stop (halt). The call is loopback-only (nginx answers
    // 404 for /internal/) and carries the deployment's shared secret. No person token, no chat token, and no route
    // in the public API reaches this.
    app.post('/internal/robots/:id/stop', express.json({ limit: '4kb' }), async (req, res) => {
        const secret = String(process.env.BOT_KILL_SECRET || '');
        const given = String(req.get('x-ov-bot-kill') || '');
        const a = Buffer.from(given);
        const b = Buffer.from(secret);
        if (!secret || a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
            return res.status(401).json({ error: 'kill.auth', detail: 'the kill switch secret is not valid' });
        }
        const id = String(req.params.id || '');
        if (!/^rob_[A-Za-z0-9_-]{4,60}$/.test(id)) return res.status(404).json({ error: 'bot.robot_not_found' });
        try {
            const robot = await domain.robots.get(id);
            if (!robot) return res.status(404).json({ error: 'bot.robot_not_found' });
            await hub.operatorCommand(id, { kind: 'user', subject: robot.owner_subject }, robot.owner_subject,
                { id: `live-stop-${Date.now()}`, kind: 'halt', value: {}, ms: 5000 });
            return res.json({ ok: true, robot_id: id, stop: true });
        } catch (err) {
            log.error('[Bot] the stop switch failed:', err && err.message);
            return res.status(500).json({ error: 'bot.kill_failed' });
        }
    });

    // The OpenVibe Frame's scripts and the showcase stylesheet the front page links (content-hashed URLs).
    app.use('/shared', require('openvibe-shared/serve').handler());

    app.get('/api/health', (req, res, next) => outbox.status().then((events) => res.json({
        ok: true, service: 'bot', version: VERSION, devices_online: hub.onlineCount(), events,
    }), next));
    const readiness = createBotReadiness({ db, valkey, keys, config, outbox, hub, release: release.release, fetchImpl });
    app.get('/api/ready', readiness.handler);
    release.mount(app, { registry: metrics.registry });

    const limits = createActorLimits({ config, valkey, now: opts.limitsNow || now, registry: metrics.registry, log });
    // A computer command may carry a file to write (≤ 256 KB, base64): its route alone takes a larger body.
    app.use(/^\/api\/v1\/machines\/[^/]+\/commands$/, express.json({ limit: '400kb' }));
    // Run's hand-off of a job (POST /api/v1/jobs): Run takes args up to 512 KB and the job frame may be 1 MiB (the
    // Link's frame limit), so this route takes a body up to that (11-18: a 10 s speech segment for the shared node's
    // Parakeet was refused 413 at 64 KB).
    app.use(/^\/api\/v1\/jobs$/, express.json({ limit: '1mb' }));
    // A clip of speech for a robot's speaker (POST /robots/:id/speech): the channel's chat TTS, base64.
    app.use(/^\/api\/v1\/robots\/[^/]+\/speech$/, express.json({ limit: '1100kb' }));
    // A stage element's body carries a game's code (up to 120,000 characters, server/stage/store.js), escaped;
    // publishing a Stage module carries the same code cap.
    app.use(/^\/api\/v1\/robots\/[^/]+\/stage\/elements(\/[^/]+)?$/, express.json({ limit: '512kb' }));
    app.use(/^\/api\/v1\/stage\/modules$/, express.json({ limit: '512kb' }));
    app.use('/api/v1', express.json({ limit: '64kb' }), (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, apiAuth.middleware, v1Router({ domain, apiAuth, limits, hub, jobs, config, submissions, routines, webhooks, claims, stageGames, stageGallery, identity, now }));
    // Stage modules are also named without the version prefix (POST /api/stage/modules, GET /api/stage/modules/@owner/name/1).
    const stageModAlias = express.Router();
    require('./stage/api').stageModuleRoutes(stageModAlias, {
        domain,
        wrap: (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
        limit: limits('bot.stage.module', { minute: 120, hour: 1200 }),
        requireManage: (req, extra) => {
            const p = req.principal || {};
            if (p.kind !== 'service') fail(403, 'bot.forbidden', 'this token may not act for an owner');
            if (!apiAuth.granted(p, 'bot.robot.manage')) fail(403, 'capability.denied', 'bot.robot.manage not granted');
            const s = extra || req.headers['x-ov-subject'] || (req.body && req.body.owner);
            if (!s) fail(422, 'bot.invalid_input', 'a service must act for a subject (X-OV-Subject or owner)');
            return userSubject(s, 'subject');
        },
        identity,
    });
    app.use('/api', (req, res, next) => {
        if (!/^\/stage\/modules(?:\/|$)/.test(req.path)) return next();
        return express.json({ limit: '512kb' })(req, res, () => {
            res.setHeader('Cache-Control', 'no-store');
            apiAuth.middleware(req, res, () => stageModAlias(req, res, next));
        });
    });
    app.use('/auth', createSessionRoutes(config, userAuth, { fetchImpl, log }));
    // POST /mcp: a robot's crowd mixers as tools for the person's own agent (server/crowd/mcp.js). A Bearer token only, the
    // person's own or a delegated one naming Bot; never a cookie, so no page's session can be ridden here.
    // …and the stage's tools on the same endpoint (server/stage/mcp.js): the person's agent puts things on their stream.
    const crowdMcp = require('./crowd/mcp').createCrowdMcp({ domain, crowdManage: require('./crowd/manage').createCrowdManage({ domain, hub }), verify: (t) => userAuth.verifyForMcp(t),
        extra: require('./stage/mcp').createStageMcp({ domain, stageGames, stageGallery, identity }) });
    // 4 MB: the stage's tools take a picture or a small pack as base64 (server/stage/mcp.js, MAX_INLINE 2 MB).
    app.post('/mcp', express.json({ limit: '4mb' }), (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); crowdMcp.handler(req, res).catch(next); });
    app.all('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'POST a JSON-RPC request.' }));
    // ── The legal pages: Terms, Privacy and DMCA on openvibe.bot itself (openvibe-shared/legal). ──
    // The document carries its own inline theme and OpenVibe Frame boot, which the strict site-wide CSP
    // refuses, so these three public pages get the front page's allowances (HOME_CSP). The `profile` is the
    // legal profile from openvibe-contracts manifests/services/bot.json (site.legalProfile).
    { const legal = require('openvibe-shared/legal');
      app.get(legal.PATHS, (req, res, next) => { res.setHeader('Content-Security-Policy', HOME_CSP); next(); }, legal.handler({ id: 'bot', service: 'bot', host: 'openvibe.bot', name: 'OpenVibe.Bot', profile: 'games' })); }
    app.use(viewerMiddleware(userAuth));
    // Crowd mixers shared on OpenVibe.Design's gallery and copied from it (plan §H2 stage 3).
    const mixerGallery = opts.mixerGallery || require('./crowd/gallery').createMixerGallery({ config, fetchImpl, log });
    const webRoutes = createWebRoutes(config, { domain, sim, onvif, robotstreamer, limits, identity, hub, log, submissions, routines, webhooks, claims, setupKeys, mixerGallery, stageGames, stageGallery, stageTape, releaseLastmod: release.full().released_at === release.full().booted_at ? undefined : release.full().released_at });
    // The stage guide for agents (docs/stage.md, server/web/stage-guide.js): hand-written Markdown, ahead of the agent
    // layer's twins. /docs/stage.md, and /docs/stage for a request that asks for Markdown; the page names it in a Link.
    {
        const stageGuide = require('./web/stage-guide');
        app.get(['/docs/stage.md', '/docs/stage'], (req, res, next) => {
            if (!stageGuide.wantsMarkdown(req)) { res.setHeader('Link', `<${config.baseUrl}/docs/stage.md>; rel="alternate"; type="text/markdown", <${config.baseUrl}/llms.txt>; rel="describedby"; type="text/plain"`); return next(); }
            res.set('Cache-Control', 'public, max-age=300').set('Vary', 'Accept').type('text/markdown; charset=utf-8').send(stageGuide.guide(config.baseUrl));
        });
    }
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the
    // public pages. Only the manifest and a twin request reach it — the layer renders every page signed out,
    // and the site's own routes answer every browser.
    {
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./agent-descriptor'),
            render: require('./agent-pages').createAgentPages({ router: webRoutes, host: new URL(config.baseUrl).hostname }).renderPublicPage,
        });
        // The page names its Markdown twin (openvibe-shared/agent-layer) and the site's llms.txt.
        app.use((req, res, next) => {
            if (req.method === 'GET' && require('./agent-pages').TWIN_PATH_RE.test(String(req.path || ''))) {
                res.setHeader('Link', require('openvibe-shared/agent-layer').linkHeaderTags(config.baseUrl + req.path, config.baseUrl + '/llms.txt').header);
            }
            next();
        });
        app.use((req, res, next) => {
            // The manifest and MCP discovery card: the rest of /.well-known/ (security.txt) belongs to the app.
            if (req.path === '/.well-known/agent.json' || req.path === '/.well-known/mcp.json' || req.path === '/.well-known/mcp') return agentRouter(req, res, next);
            const p = String(req.path || '');
            const named = p.endsWith('.md') || (req.query && req.query.format === 'markdown');
            // The map's own Markdown twin: /llms.txt.md and /llms.txt?format=markdown are answered by the site's own route
            // (web/routes.js). The layer renders pages and has none for the map, so it would answer "# Not found".
            if (named && (p === '/llms.txt' || p === '/llms.txt.md')) return next();
            if (named || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
            return next();
        });
    }
    app.use(webRoutes);

    app.use((req, res) => {
        if (req.path.startsWith('/api/') || req.path.startsWith('/internal/') || req.accepts(['application/json', 'text/html']) !== 'text/html') {
            return http.sendProblem(res, 404, 'not_found', { ctx: req.ov });
        }
        res.setHeader('Content-Security-Policy', HOME_CSP);
        return res.status(404).type('html').set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').send(renderNotFound({ config }));
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        restoreRouteMount(req);
        if (err && err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov });
        const refused = inputError(err);
        if (refused && !res.headersSent && req.path.startsWith('/api/')) return http.sendProblem(res, 422, refused.code, { detail: refused.detail, ctx: req.ov });
        if (err && err.status && err.code && !res.headersSent && req.path.startsWith('/api/')) return http.sendProblem(res, err.status, err.code, { detail: err.detail, ctx: req.ov });
        log.error('[Bot] unhandled error:', err);
        if (res.headersSent) return undefined;
        if (req.path.startsWith('/api/')) return http.sendProblem(res, 500, 'bot.internal', { ctx: req.ov });
        return res.status(500).type('text/plain').send('Something went wrong\n');
    });

    Object.assign(app.locals, { config, db, valkey, domain, keys, outbox, usage, meter, hub, jobs, offers, sim, onvif, userAuth, metrics, submissions, routines, webhooks, claims, setupKeys, stageGames, stageTape, traffic, robotstreamer });
    return app;
}

module.exports = { createApp, VERSION };
