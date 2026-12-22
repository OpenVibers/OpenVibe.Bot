'use strict';

/**
 * Server request analytics (plan-analytics-1219 P1): Bot's HTTP requests counted by
 * openvibe-sdk/analytics and delivered to Network's P1 ingest (POST /api/v1/analytics/ingest, the
 * network.analytics.ingest cap), like the Events outbox: env-gated and created once at boot. Unset
 * ANALYTICS_INGEST_URL (tests, drills, not yet turned on) → null and nothing is mounted. Configured
 * but half-set (no 32-byte ANALYTICS_VISITOR_KEY, or no service token) → null with one warning: a
 * service must never fail to boot over counting. The collector itself never throws into a request,
 * hashes visitors with the daily-rotating key (never a raw address) and names no account on its own.
 * Turning it on for real is Claude's step: the ingest grant for Bot's principal in Network's
 * deployment config, then the env here.
 *
 * The visitor is the caller's own address, not nginx's: Bot only listens behind nginx on 127.0.0.1, so
 * the socket address is the proxy's for everyone. The address is decided exactly as Express does with
 * `trust proxy` = config.trustProxy (and as realtime.js clientAddress does for /watch): a forwarded
 * address is believed only through that many trusted hops, so a caller cannot pick their own.
 *
 * The route is the full template — the mount (`/api/v1`, `/auth`, …) plus the route's own path — and a
 * constrained parameter is reduced to its name (`:action(join|leave)` → `:action`), so the ingest never
 * sees a real ID and never loses a route the SDK's template check would refuse.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');

/** How long the shutdown waits for the last batch: telemetry, the DB and Valkey close first, always. */
const STOP_LIMIT_MS = 1000;
// A mount Bot uses is a fixed path of plain lowercase words (`/api/v1`, `/auth`); anything else (a pattern
// or a parameter in the mount, which would carry a real value) leaves the route unnamed.
const STATIC_MOUNT = /^(?:\/[a-z][a-z0-9-]*)*$/;
const PARAM_PATTERN = /(:[A-Za-z0-9_$]+)\((?:\\.|[^()\\])*\)/g;
const PARAM_OPTIONAL = /(:[A-Za-z0-9_$]+)\?/g;

/** The caller's address as Express decides it with the same trust proxy hop count (config.trustProxy). */
function clientAddress(req, trustProxy) {
    const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',').map((s) => s.trim()).filter(Boolean).reverse();
    const chain = [(req.socket && req.socket.remoteAddress) || '', ...forwarded];
    const hops = Number.isInteger(trustProxy) && trustProxy > 0 ? trustProxy : 0;
    return chain[Math.min(hops, chain.length - 1)];
}

/** The route template for a matched mount + route path, or null when it cannot be named without a real value. */
function routeTemplate(baseUrl, path) {
    if (typeof path !== 'string') return null;
    const base = typeof baseUrl === 'string' ? baseUrl : '';
    if (!STATIC_MOUNT.test(base)) return null;
    const plain = path.replace(PARAM_PATTERN, '$1').replace(PARAM_OPTIONAL, '$1');
    const full = base && plain === '/' ? base : base + plain;
    return full || '/';
}

/**
 * Express restores req.baseUrl when a router hands an error on to the app's error handler, so by the
 * time a response finishes the mount may be gone while req.route still names the inner route. The mount
 * is therefore read at the moment the route is matched (Express assigns req.route then).
 */
function trackMount(req, mounts) {
    let route = req.route;
    mounts.set(req, req.baseUrl || '');
    Object.defineProperty(req, 'route', {
        configurable: true, enumerable: true,
        get: () => route,
        set(value) { route = value; mounts.set(req, req.baseUrl || ''); },
    });
}

/** Stop the collector, but never for longer than `ms`: what has not gone by then is dropped. */
function stopWithin(collector, ms = STOP_LIMIT_MS) {
    if (!collector) return Promise.resolve();
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, ms); if (timer.unref) timer.unref(); });
    return Promise.race([Promise.resolve().then(() => collector.stop()).catch(() => {}), limit]).finally(() => clearTimeout(timer));
}

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    try {
        const internalUrl = config.network && config.network.internalUrl;
        if (!config.oauth || !config.oauth.clientSecret || !internalUrl) {
            throw new Error('Bot has no service token (OV_OAUTH_CLIENT_SECRET / Network internal URL), so analytics cannot be sent');
        }
        const tokens = serviceAuth.createTokenClient({
            tokenUrl: `${internalUrl}/oauth/token`, clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret, audience: 'openvibe.network',
            scope: 'network.analytics.ingest', fetchImpl,
        });
        let site = 'openvibe.bot';
        try { site = new URL(config.baseUrl).hostname || site; } catch { /* keep the canonical Bot host */ }
        const mounts = new WeakMap();
        const collector = collect({
            ingestUrl, site, fetch: fetchImpl,
            visitorKey: env.ANALYTICS_VISITOR_KEY,
            clientIp: (req) => clientAddress(req, config.trustProxy),
            describeRequest: (req) => ({ route: req.route ? routeTemplate(mounts.get(req), req.route.path) : null }),
            getServiceToken: async () => {
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
        const middleware = (req, res, next) => {
            try { trackMount(req, mounts); } catch { /* counting never stands in a request's way */ }
            return collector(req, res, next);
        };
        return Object.assign(middleware, {
            recordUpgrade: collector.recordUpgrade, stats: collector.stats, flush: collector.flush, stop: collector.stop,
        });
    } catch (e) {
        log.warn(`[Bot] analytics collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, clientAddress, routeTemplate, stopWithin, STOP_LIMIT_MS };
