'use strict';

/**
 * OpenVibe.Bot — process entry. `node server/index.js`
 * Listens on PORT (4630) behind nginx (openvibe.bot); see deploy/.
 *
 * Boot (ADR-035): apply migrations/ with the owner role (DATABASE_DIRECT_URL, one direct connection,
 * closed afterwards), seed the shipped profiles, then serve on the pooled runtime role (DATABASE_URL)
 * with Valkey (VALKEY_URL) for what the processes share. Several processes may start together: the
 * migration run is serialised by an advisory lock.
 *
 * Background jobs (BOT_JOBS=off disables them): the events outbox relay, the 30-day audit prune, the
 * pairing-code sweep, the turn-queue sweep (expire a turn, promote the next waiting person) and the job usage
 * relay to Billing (BOT_BILLING_URL and BOT_BILLING_TOKEN; unset, readings wait in run_usage_outbox).
 */
const { loadConfig } = require('./config');
const { openDb, migrate } = require('./db');
const { seedProfiles } = require('./profiles');
const { createApp } = require('./app');
const { createValkey } = require('openvibe-sdk/valkey');
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');
const { startSubscriptions, TOPICS } = require('openvibe-sdk/account-data');
const { createRegistry } = require('openvibe-shared/metrics');

async function main() {
    const config = loadConfig();
    const registry = createRegistry();
    const db = openDb(config, { registry });
    const m = await migrate(config, { serving: db });
    if (m.held.length) console.warn(`[Bot] migrations held: ${m.held.map((h) => `${h.id} (${h.reason})`).join('; ')}`);
    await seedProfiles(db, { log: console });
    require('./kits').catalogue();   // the kit catalogue is validated at boot: a bad server/kits/*.json stops it here
    const valkey = createValkey({ url: config.valkey.url, prefix: config.valkey.prefix });

    const app = createApp({ config, db, valkey, registry });
    const { domain, keys, outbox, usage, meter, hub, offers, sim, onvif, routines, webhooks, claims, setupKeys, stageTape, traffic } = app.locals;
    keys.start().catch(() => { /* logged by the JWKS client */ });

    const timers = [];
    if (config.jobs.enabled) {
        const every = (ms, fn) => { const t = setInterval(() => { Promise.resolve().then(fn).catch((e) => console.warn('[Bot] job:', e.message)); }, ms); t.unref(); timers.push(t); };
        every(6 * 3600 * 1000, () => domain.audit.prune(30));
        every(30 * 60 * 1000, () => domain.pairing.prune());
        every(30 * 60 * 1000, () => claims.prune());   // device claims a day past their time (server/claims.js)
        every(6 * 3600 * 1000, () => setupKeys.prune());   // card setup keys a month past their time (server/setup-keys.js)
        every(6 * 3600 * 1000, () => stageTape.prune());   // the stage's tape after 30 days (server/stage/tape.js)
        every(1000, async () => { for (const robotId of await domain.queue.sweep()) hub.broadcast(robotId); });
        timers.push(require('./jobs/args-end').start(db));   // ended jobs' long arguments leave their rows
        every(60 * 1000, () => require('./jobs/store').sweepInputs(db, Date.now()));   // inline input copies past their job's ttl (server/jobs/input-refs.js)
        every(60 * 1000, async () => { const n = await require('./jobs/store').endLost(db, Date.now()); if (n) console.warn(`[Bot] ${n} job(s) ended: their machine never said how`); });
        outbox.start();
        usage.start();
        routines.start();   // scheduled routines (server/routines.js)
        webhooks.start();   // robot webhook deliveries (server/webhooks.js)
        offers.start();     // the worker offers of the machines connected here, to Network (server/jobs/offers.js)
        // The model pages in OpenVibe.Search (server/search-index.js; off without BOT_SEARCH_URL).
        require('./search-index').createModelSearchIndex({ config, db, log: console }).start();
    }

    // Socket activation (2026-10-31): systemd's .socket unit holds the listener across restarts, so a deploy
    // queues requests in the kernel instead of answering 502. Without the socket unit, the usual listen.
    const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
    const server = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => {
        console.log(`[Bot] ${config.nodeEnv} on http://${config.host}:${config.port}, public ${config.baseUrl} (store ${db.store}; valkey ${valkey ? 'on' : 'off: per process'})`);
        console.log(`[Bot] profiles from server/profiles; events relay ${outbox.enabled ? `to ${config.events.url}` : 'off (outbox accumulates)'}; usage relay ${usage.enabled ? `to ${config.billing.url}` : 'off (readings wait)'}; ai meter ${meter.enabled ? `to ${config.ai.internalUrl}` : 'off'}; heartbeat ${config.device.heartbeatMs} ms, offline after ${config.device.heartbeatMs * config.device.offlineMisses + config.device.offlineGraceMs} ms`);
    });
    server.keepAliveTimeout = 65_000;
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each minute, stored in this service's telemetry_samples table; rows older than 14 days go daily.
    telemetry.init({ service: 'bot', sink: createPgTelemetrySink({ db: db, log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    const telemetryRetention = startTelemetryRetention({ db: db, log: console, olderThanDays: 14 });
    server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
    // The robots whose profile's driver is `sim` get their in-process device back (server/sim); the ones whose
    // driver is `onvif` get their configured camera attached server-side (server/onvif).
    sim.startAll().then((n) => n && console.log(`[Bot] simulator: ${n} sim robots`), (e) => console.warn(`[Bot] simulator: ${e.message}`));
    onvif.startAll().then((n) => n && console.log(`[Bot] onvif: ${n} cameras`), (e) => console.warn(`[Bot] onvif: ${e.message}`));

    // systemd sends SIGTERM (SIGINT by hand); openvibe-sdk/service's gracefulStop takes the signal, runs the stop
    // steps in order (nothing new starts), drains the HTTP server, runs the close steps, then exits. The stop steps
    // keep the old hand-written shutdown's exact order, and hub.close stays a stop step BEFORE the drain: upgraded
    // WebSocket sockets are not tracked by server.close. drainMs bounds the drain; deadlineMs 5000 keeps the old 5 s
    // hard timer and deadlineExitCode 0 its exit 0. Bot's manifest declares no lifecycle.shutdown deadline, so the
    // kit's 5000 ms default is the right value.
    // The two account subscriptions at OpenVibe.Events (ADR-033), created when missing; off without EVENTS_URL,
    // BOT_EVENTS_SECRET or the client secret.
    // Plus network.link.revoked (a machine revoked on Network) and network.link.access.revoked (either owner ended
    // a machine grant): both act at once in app.js onEvent.
    const subscriptions = startSubscriptions({
        topics: [...TOPICS, 'network.link.revoked', 'network.link.access.revoked'],
        eventsUrl: config.events.url, endpoint: `http://127.0.0.1:${config.port}/internal/events`, secret: config.events.secrets[0],
        networkInternalUrl: config.network.internalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
    });

    const { stop: shutdown } = gracefulStop({
        name: 'Bot',
        server,
        drainMs: 4000,
        deadlineMs: 5000,
        deadlineExitCode: 0,
        stop: [
            () => timers.forEach(clearInterval),
            () => routines.stop(),
            () => webhooks.stop(),
            () => offers.stop(),
            () => keys.stop(),
            () => sim.stopAll(),
            () => onvif.stopAll(),
            () => app.locals.robotstreamer.stopAll(),
            () => hub.close().catch(() => {}),
            () => outbox.stop(),
            () => usage.stop(),
            () => meter.close().catch(() => {}),
            () => { if (subscriptions) subscriptions.stop(); },
        ],
        close: closeSteps({ telemetryRetention, telemetry, db, valkey, traffic }),
    });
    return { app, server, shutdown };
}

/**
 * What the graceful stop closes once the server has drained, in order. Request analytics is last: its final batch
 * waits for nothing else and the SDK holds it to its own stopMs (1 s), so it never eats the deadline the steps before
 * it need.
 */
function closeSteps({ telemetryRetention, telemetry, db, valkey, traffic }) {
    return [
        async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); },
        () => db.close().catch(() => {}),
        () => valkey && valkey.close().catch(() => {}),
        () => traffic?.stop(),
    ];
}

if (require.main === module) {
    main().catch((e) => {
        console.error(`[Bot] could not start: ${e.message}`);
        process.exit(1);
    });
}

module.exports = { main, closeSteps };
