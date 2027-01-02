'use strict';

/**
 * /api/v1 — Bot's API for services (capability-guarded Network service tokens, audience openvibe.bot)
 * and for people (their Network user token as a Bearer). Every POST needs an Idempotency-Key except
 * pairing (a one-time code is its own idempotency). Errors are RFC 9457 problem+json; the owner manages
 * robots, operators and devices, and reads the audit.
 *
 * | Method & path                                  | Capability (services)  | People                              |
 * |------------------------------------------------|------------------------|-------------------------------------|
 * | GET    /profiles, /profiles/:id                | — (public)             | anyone                              |
 * | POST   /profiles/validate                      | — (public)             | anyone (the profile validator)      |
 * | GET    /kits, /kits/:id                        | — (public)             | anyone                              |
 * | GET    /resources, /resources/:ovrn            | bot.resource.read      | — (services only, loopback)         |
 * | GET    /me                                     | — (a person)           | anyone signed in (an app token: itself) |
 * | GET    /robots                                 | bot.robot.read         | own robots (?owner= only themself)  |
 * | POST   /robots                                 | bot.robot.manage       | the owner (new robot + pairing code)|
 * | GET    /robots/:id                             | bot.robot.read         | a member (owner/operator/viewer)    |
 * | PATCH  /robots/:id                             | bot.robot.manage       | owner                               |
 * | POST   /robots/:id/commission                  | bot.robot.manage       | the owner, as a person, { confirm: true } |
 * | POST   /robots/:id/uncommission                | bot.robot.manage       | the owner, as a person              |
 * | DELETE /robots/:id                             | bot.robot.manage       | owner                               |
 * | POST   /robots/:id/pairing-code                | bot.robot.manage       | owner                               |
 * | GET|POST /robots/:id/operators                 | bot.robot.read/manage  | owner (write) / member (read)       |
 * | GET    /robots/:id/role                       | bot.robot.control      | a service asking about a subject, or a person asking about themself |
 * | DELETE /robots/:id/operators/:subject          | bot.robot.manage       | owner                               |
 * | GET    /robots/:id/devices                     | bot.robot.read         | a member                            |
 * | POST   /devices/:id/rotate, /revoke            | bot.device.connect     | the robot's owner                   |
 * | POST   /devices/bind                            | — (a Link token)       | a machine paired for Bot on Network |
 * | POST   /robots/:id/commands                     | bot.robot.control      | owner or operator                   |
 * | POST   /robots/:id/speech                       | bot.robot.control      | a service, for the robot's owner or a Mod: a clip for its speaker |
 * | POST   /robots/:id/control-ticket               | bot.robot.control      | a member (or anyone on a queue robot): a Drive ticket |
 * | GET    /robots/:id/audit                        | bot.robot.read         | owner (paged)                       |
 * | GET    /robots/:id/streaming                    | bot.robot.read         | a member                            |
 * | POST   /robots/:id/streaming                    | bot.robot.manage       | the owner                           |
 * | POST   /jobs, /jobs/:id/cancel, /jobs/:id/stdin, GET /jobs/:id | bot.job.dispatch | — (services only)         |
 * | POST   /pair                                    | — (one-time code)      | the agent (code is the credential)  |
 * | POST   /claims                                  | — (anyone)             | a device asking to be added: a code |
 * | POST   /machines/:id/watch-links               | bot.machine.watch_link | the owner, or their agent for them |
 * | POST   /machines/:id/relay                     | bot.machine.relay      | Network: an agent.task for the machine|
 * | POST   /machines/:id/agent-computer, watch-probe| — (the owner or the network's hub) | as the person |
 * | POST   /machines/:id/network-for               | — (the owner or the network's hub) | the owner only: owner or everyone |
 * | POST   /machines/:id/screen                    | — (the owner or the network's hub) | the owner only |
 * | GET    /machines/:id/desks, /shares            | — (the owner or the network's hub) | the owner only |
 * | POST   /machines/:id/desks/:desk/stop, /live   | — (the owner or the network's hub) | the owner only |
 * | GET    /claims/:id                              | — (X-OV-Claim-Secret)  | that device: pending, or its pairing|
 *
 * With BOT_PAIRING_AUTHORITY=network the pairing codes are Network's and POST /pair answers 410 bot.pairing_moved.
 */
const { validCallWord, DEFAULT_CALL_WORD } = require('../voice');
const express = require('express');
const { parseSteps, stepHelp, AGENT_MAX_STEPS, AGENT_MAX_S } = require('../routines');
const { http } = require('openvibe-contracts');
const { fail, userSubject, isRobotId, json } = require('../util');
const { createMachineScreen } = require('../machine-screen');
const { createScreenShares } = require('../screen-shares');
const { getProfile, listProfiles, checkProfile } = require('../profiles');
const machineRoles = require('../machine-roles');
const { driverReport } = require('../device-drivers');
const kits = require('../kits');
const resourceIndex = require('./resource-index');
const resourceControl = require('./resource-control');
const { aiOf, computerCaps, offersToNetwork, offersSpeech } = require('../machine-ai');
const { aiUses } = require('../machine-ai-uses');
const deskLeases = require('./desk-leases');
const agentSteps = require('../agent-steps');
const { readiness } = require('../fleet');

const CAP = {
    read: 'bot.robot.read',
    manage: 'bot.robot.manage',
    control: 'bot.robot.control',
    connect: 'bot.device.connect',
    dispatch: 'bot.job.dispatch',
    computer: 'bot.computer.control',
    ai: 'bot.machine.ai',
    // The network's machines hub (plan L34): a service acts for a person on their own machines.
    machine: 'bot.machine.manage',
    // A watch link to a machine's desk (plan L55): the owner's agent shows the desk it works on, inside a chat.
    watchLink: 'bot.machine.watch_link',
    // Network's machine-access relay (Contracts 0.409.0): an agent task for a machine's own agent.
    relay: 'bot.machine.relay',
    // Read a person's own machines for them, read-only (Contracts 0.455.0): Codes' spare-usage planner (plan AD.37).
    machineRead: 'bot.machine.read',
};
/** The services that may read a person's machines for them (bot.machine.read), and nothing else. */
const MACHINE_READERS = new Set(['svc:codes']);

/** Services that act as a person's agent (plan T15/T17): they drive a robot only where its owner turned agent_control on. */
const AGENT_SERVICES = new Set(['svc:actor']);
/**
 * Services that use a person's machine, each only for the kinds it is allowed and only where the owner turned on its
 * switch on openvibe.link/machines: the agent (any computer kind) and Watch's node source (read-only probes).
 */
/** The job worker a machine's Link last reported (status.capabilities.worker), as the card needs it, or null. */
function workerOut(capabilities) {
    let caps = capabilities;
    if (typeof caps === 'string') { try { caps = JSON.parse(caps); } catch { caps = null; } }
    const w = caps && typeof caps === 'object' && caps.worker && typeof caps.worker === 'object' ? caps.worker : null;
    if (!w) return null;
    const classes = Array.isArray(w.runtime_classes) ? w.runtime_classes.filter((c) => typeof c === 'string' && /^[a-z]{1,16}$/.test(c)).slice(0, 8) : [];
    return { classes, serve_others: w.serve_others === true, egress: typeof w.egress === 'string' ? w.egress.slice(0, 32) : null };
}

const MACHINE_SERVICES = {
    'svc:actor': { kinds: null, flag: 'agent_computer', off: 'the owner has not let their agent use this computer' },
    'svc:watch': { kinds: new Set(['probe']), flag: 'watch_probe', off: 'the owner has not let their watches check things from this computer' },
    // AI (contracts 0.219.0): OpenVibe.AI runs a model on the owner's own model server for the owner, or — only for a
    // machine whose ai plugin offers its models to the network — a community request that opted in (below).
    // A command that says `community: true` runs on the machine's offer to the network instead, so the Link ai plugin's
    // own opt-in (capabilities.ai.offer.enabled) stands in for the "Let my AI use this computer's models" switch.
    'svc:ai': { kinds: new Set(['ai']), flag: 'ai_models', off: 'the owner has not let their AI use this computer\'s models', cap: 'bot.machine.ai', community: true },
};
/**
 * A machine offering its models to the network (OpenVibe Link ai plugin 0.3.0): the owner turned on "Offer to the
 * network" and the offer names its models. Hours, concurrency and price are the plugin's to enforce; Bot only decides
 * whether AI may send a community run here at all.
 */
function communityAi(capabilities) {
    return offersToNetwork(aiOf(capabilities));
}
// The network's machines hub (plan L34): the one service that acts for a person on their own machines. The
// capability alone is not enough: any service holding it could name any person in X-OV-Subject, so the hub is
// this service and no other.
const HUB_SERVICE = 'svc:network';
// A model on a person's machine is OpenVibe.AI's and the owner's only: no other service sends kind ai.
const AI_KIND = 'ai';
/**
 * The services that may make a watch link to a person's machine desk (plan L55): the owner's own agent, which shows
 * the desk it works on in a chat. The capability alone is not enough — a service holding it could name any person in
 * X-OV-Subject — so the service is this one, and the machine is the named person's own.
 */
const WATCH_LINK_SERVICES = new Set(['svc:actor']);

function v1Router({ domain, apiAuth, limits, hub, jobs: jobService, config, submissions = null, routines = null, webhooks = null, claims = null, stageGames = null, stageGallery = null, identity = null, now = () => Date.now() }) {
    const r = express.Router();
    // Run mirrors every open job's state from GET /jobs/:id once a second by design (its poller, RUN_POLL_MS), and only
    // the job dispatcher may read it (requireJobDispatch). Counted in every GET's bucket (3,000 an hour), one job
    // running an hour went past it: 12-09, 3,246 refusals in 15 minutes, and a job the machine had already failed
    // stayed "placed" in Run and "queued" in Codes until the person cancelled it. Those reads have their own bucket.
    const readLimit = limits.reads('bot.read');
    const jobStateReads = limits('bot.jobs.state', { minute: config.actorLimits.jobStateMinute, hour: config.actorLimits.jobStateHour });
    const JOB_STATE = /^\/jobs\/[^/]+\/?$/;
    r.use((req, res, next) => ((req.method === 'GET' || req.method === 'HEAD') && JOB_STATE.test(req.path) ? jobStateReads(req, res, next) : readLimit(req, res, next)));
    // Control first (bot.resource.control), then the index (bot.resource.read) for everything else under /resources.
    r.use('/resources/control', limits('bot.control', { minute: 120, hour: 1200 }), resourceControl.router({ domain, apiAuth, hub }));
    r.use('/resources', resourceIndex.router({ db: domain.db, apiAuth, hub, baseUrl: config.baseUrl }));
    // Run's sessions lease one desk each (contracts 0.223.0, bot.desk.session): desk hosts, leases and their commands.
    r.use(deskLeases.router({ domain, apiAuth, hub, config, limit: limits('bot.desk_session', { minute: 600, hour: 6000 }) }));
    const manage = limits('bot.robot.manage', { minute: 30, hour: 300 });
    const modulePublish = limits('bot.stage.module', { minute: 120, hour: 1200 });
    const control = limits('bot.control', { minute: 120, hour: 1200 });
    const machineScreen = createMachineScreen({ domain, hub });
    // The share links themselves (server/screen-shares.js): the web page makes them for the owner, this route for the
    // owner's agent, both on the same table.
    const shares = createScreenShares({ db: domain.db, domain, hub, machineScreen });
    // The command route counts against the acted-for person, not the service token: a bound channel's chat
    // forwards many viewers' commands through one service, and each viewer gets their own bucket. A service
    // is also capped by its own token (bot.control.service, 10× the per-person bucket): the subject is only
    // shape-checked here, so a service naming a fresh well-formed viewer on every request would otherwise
    // never reach a ceiling.
    const commandControl = limits.actedFor('bot.control', { minute: 120, hour: 1200 },
        { minute: config.actorLimits.controlServiceMinute, hour: config.actorLimits.controlServiceHour });
    const pair = limits('bot.pair', { minute: 20, hour: 200 });
    // The hub's routes: a service naming a person is counted against that person, as their own token is.
    const machineManage = limits.actedFor('bot.machine.manage', { minute: 30, hour: 300 });
    // A watch link (plan L55): counted against the person whose desk it is, and against the agent's own token.
    const watchLink = limits.actedFor('bot.machine.watch_link', { minute: 30, hour: 300 }, { minute: 60, hour: 600 });
    const jobs = limits('bot.jobs', { minute: 120, hour: 1200 });

    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    const me = (req) => (req.principal.kind === 'user' ? req.principal.subject : null);
    /** Only a person or a service acts for an owner: no token → 401, any other kind (a Link token) → 403. */
    const fence = (req) => {
        if (req.principal.kind === 'anonymous') fail(401, 'bot.sign_in', 'sign in to do that');
        if (req.principal.kind !== 'user' && req.principal.kind !== 'service') fail(403, 'bot.forbidden', 'this token may not act for an owner');
    };
    /** A person acts only as themself: naming anyone else (owner / X-OV-Subject) is refused, never ignored. */
    const self = (req, ...named) => {
        const subject = req.principal.subject;
        if (named.some((s) => s != null && s !== '' && s !== subject)) fail(403, 'bot.forbidden', 'you may only act for yourself');
        return subject;
    };
    /** The subject a call acts for: a person's own subject, or a service's X-OV-Subject / body.owner. */
    const actedFor = (req, extra) => {
        fence(req);
        if (req.principal.kind === 'user') return self(req, extra, req.headers['x-ov-subject'], req.body?.owner);
        const s = extra || req.headers['x-ov-subject'] || req.body?.owner;
        if (!s) fail(422, 'bot.invalid_input', 'a service must act for a subject (X-OV-Subject or owner)');
        return userSubject(s, 'subject');
    };
    const requireManage = (req, extra) => { if (req.principal.kind === 'service' && !apiAuth.granted(req.principal, CAP.manage)) fail(403, 'capability.denied', `${CAP.manage} not granted`); return actedFor(req, extra); };
    const requireRead = (req) => { fence(req); if (req.principal.kind === 'service' && !apiAuth.granted(req.principal, CAP.read)) fail(403, 'capability.denied', `${CAP.read} not granted`); };
    const requireControlCap = (req) => { if (req.principal.kind === 'service' && !apiAuth.granted(req.principal, CAP.control)) fail(403, 'capability.denied', `${CAP.control} not granted`); };
    /** Run → Bot job dispatch is a service-to-service call: only a service token holding bot.job.dispatch. */
    const requireJobDispatch = (req) => {
        if (req.principal.kind === 'anonymous') fail(401, 'bot.sign_in', 'sign in to do that');
        if (req.principal.kind !== 'service') fail(403, 'bot.forbidden', 'job dispatch is a service-to-service call');
        if (!apiAuth.granted(req.principal, CAP.dispatch)) fail(403, 'capability.denied', `${CAP.dispatch} not granted`);
    };

    // Both fence before the lookup: without a token (or with a Link token) a real robot id and a made-up one
    // get the same answer.
    async function member(req, robotId, roles = ['owner', 'operator', 'viewer']) {
        fence(req);
        const robot = await domain.robots.get(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (req.principal.kind === 'service') { requireRead(req); return { robot, role: 'service' }; }
        const subject = me(req);
        const role = subject ? await domain.members.roleOf(robotId, subject) : null;
        if (!role || !roles.includes(role)) fail(403, 'bot.forbidden', 'you have no access to this robot');
        return { robot, role };
    }
    async function owner(req, robotId) {
        fence(req);
        const robot = await domain.robots.get(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (req.principal.kind === 'service') { requireManage(req); return robot; }
        if (robot.owner_subject !== me(req)) fail(403, 'bot.forbidden', 'only the owner may do that');
        return robot;
    }
    /** The audit is a read: the owner for a person, a service with bot.robot.read (no subject needed). */
    async function ownerOrRead(req, robotId) {
        fence(req);
        const robot = await domain.robots.get(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (req.principal.kind === 'service') { requireRead(req); return robot; }
        if (robot.owner_subject !== me(req)) fail(403, 'bot.forbidden', 'only the owner may do that');
        return robot;
    }

    // ── Profiles (public read) ────────────────────────────────────────────────────────────────────
    r.get('/profiles', wrap(async (req, res) => {
        const rows = await listProfiles(domain.db);
        res.json({ profiles: rows.map((p) => p.profile) });
    }));
    // Bot's public key for community profiles' signatures (server/submissions.js): Ed25519 over the canonical JSON.
    r.get('/profiles/signing-key', wrap(async (req, res) => {
        const key = submissions && submissions.signingKey();
        if (!key) fail(404, 'bot.signing_unavailable', 'no profile signing key is configured');
        res.json({ key });
    }));
    // A community profile also carries the signature its approval made, and where its driver and guide are.
    r.get('/profiles/:id', wrap(async (req, res) => {
        const p = await getProfile(domain.db, req.params.id);
        if (!p) fail(404, 'bot.profile_not_found', 'no such profile');
        const signature = submissions && p.id.startsWith('community.') ? await submissions.signatureFor(p.id, p.version) : null;
        res.json({ profile: p.profile, ...(signature ? { signature } : {}) });
    }));
    // The same validator the /docs/profiles form runs (server/profiles checkProfile): a profile in,
    // { valid, problems[] } out. Public, and rate-limited per address exactly as the form is.
    r.post('/profiles/validate', limits('bot.docs.validate', { minute: 30, hour: 300 }), wrap((req, res) => {
        const body = req.body;
        const value = body && typeof body.profile === 'object' && body.profile !== null ? body.profile : body;
        const result = checkProfile(value);
        res.json({ valid: result.valid, problems: result.problems, ...(result.profile ? { profile: result.profile } : {}) });
    }));

    // ── Kits (public read; the "Get a robot" catalogue, server/kits/*.json) ────────────────────────
    r.get('/kits', wrap(async (req, res) => {
        res.json({ kits: kits.list() });
    }));
    r.get('/kits/:id', wrap(async (req, res) => {
        const kit = kits.get(req.params.id);
        if (!kit) fail(404, 'bot.kit_not_found', 'no such kit');
        res.json({ kit });
    }));

    // ── The caller's account ─────────────────────────────────────────────────────────────────────
    // Who this token is: the one place a person (or their agent) asks for the usr_ id an owner names
    // elsewhere on the network. A service token answers for its own subject, never for a person.
    r.get('/me', wrap(async (req, res) => {
        fence(req);
        if (req.principal.kind === 'service') {
            return res.json({ subject: req.principal.sub, username: null, display_name: null, kind: 'service' });
        }
        res.json({
            subject: req.principal.subject, username: req.principal.username || null,
            display_name: req.principal.name || null, kind: 'user',
        });
    }));

    // ── Robots ────────────────────────────────────────────────────────────────────────────────────
    /**
     * A robot as /api/v1 answers it: its owner, the limits actually enforced (never a bare `{}` that reads
     * as "no limits"), and where each came from. The gate and the device's config frame use the same
     * computation, so this can never disagree with what the robot does.
     */
    async function presentRobot(robot) {
        const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const profile = row ? row.profile : null;
        const overrides = json(robot.limits, {});
        const fromRobot = {};
        for (const k of ['max_speed', 'max_turn', 'max_command_ms']) if (overrides[k] != null) fromRobot[k] = overrides[k];
        return {
            ...domain.present.robot(robot),
            owner_subject: robot.owner_subject,
            effective_limits: domain.control.deviceLimits(robot, profile),
            limits_source: { profile: (profile && profile.limits) || {}, robot: fromRobot },
        };
    }
    const presentRobots = (rows) => Promise.all(rows.map(presentRobot));
    r.get('/robots', wrap(async (req, res) => {
        requireRead(req);
        const target = req.principal.kind === 'user' ? self(req, req.query.owner, req.headers['x-ov-subject'])
            : (req.query.owner ? userSubject(req.query.owner, 'owner') : null);
        if (!target) fail(422, 'bot.invalid_input', 'owner is required');
        res.json({ robots: await presentRobots(await domain.robots.list(target)) });
    }));
    r.post('/robots', manage, wrap(async (req, res) => {
        const ownerSubject = requireManage(req, req.body?.owner);
        // ?owner= is refused, never ignored: as on GET /robots it may name only the subject the call acts for.
        if (req.query.owner != null && req.query.owner !== '' && req.query.owner !== ownerSubject) fail(403, 'bot.forbidden', 'you may only act for yourself');
        const { robot, pairing } = await domain.robots.create({
            owner: ownerSubject, name: req.body?.name, profile_id: req.body?.profile_id,
            access_policy: req.body?.access_policy, limits: req.body?.limits || {},
        });
        res.status(201).json({ robot: await presentRobot(robot), pairing });
    }));
    r.get('/robots/:id', wrap(async (req, res) => {
        const { robot, role } = await member(req, req.params.id);
        res.json({ robot: await presentRobot(robot), role });
    }));
    r.patch('/robots/:id', manage, wrap(async (req, res) => {
        await owner(req, req.params.id);
        const updated = await domain.robots.update(req.params.id, { name: req.body?.name, access_policy: req.body?.access_policy, limits: req.body?.limits },
            { subject: me(req), kind: req.principal.kind });
        if (req.body?.limits !== undefined) await hub.refreshConfig(req.params.id);   // the device enforces the new limits and allowlist at once
        res.json({ robot: await presentRobot(updated) });
    }));
    // Commissioning (safety): the owner, as a person, may raise this robot's max_speed/max_turn above the
    // profile's defaults and up to its ceiling. The domain refuses a service even with bot.robot.manage, so
    // no agent or app can ever widen a robot's limits. Uncommissioning returns to the defaults at once.
    r.post('/robots/:id/commission', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const updated = await domain.robots.commission(robot.id, { subject: me(req), kind: req.principal.kind }, { confirm: req.body?.confirm });
        res.json({ robot: domain.present.robot(updated) });
    }));
    r.post('/robots/:id/uncommission', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const updated = await domain.robots.uncommission(robot.id, { subject: me(req), kind: req.principal.kind });
        res.json({ robot: domain.present.robot(updated) });
    }));
    r.delete('/robots/:id', manage, wrap(async (req, res) => {
        await owner(req, req.params.id);
        await domain.robots.remove(req.params.id);
        res.status(204).end();
    }));
    r.post('/robots/:id/pairing-code', manage, wrap(async (req, res) => {
        await owner(req, req.params.id);
        res.status(201).json(await domain.pairing.create(req.params.id, me(req)));
    }));

    // ── Routines and webhooks (server/routines.js, server/webhooks.js): the owner's, or a service's with manage ──
    const presentRoutine = (r) => ({
        id: r.id, robot_id: r.robot_id, name: r.name, steps: r.source, trigger: typeof r.trigger === 'string' ? JSON.parse(r.trigger) : r.trigger,
        enabled: r.enabled, next_run_at: r.next_run_at ? new Date(r.next_run_at).toISOString() : null,
        last_run_at: r.last_run_at ? new Date(r.last_run_at).toISOString() : null, last_result: r.last_result || null,
    });
    const needAutomation = () => { if (!routines || !webhooks) fail(503, 'bot.unavailable', 'automation is not available'); };
    r.get('/robots/:id/routines', wrap(async (req, res) => {
        needAutomation();
        await ownerOrRead(req, req.params.id);
        res.json({ routines: (await routines.list(req.params.id)).map(presentRoutine) });
    }));
    // ── People's own crowd mixers (plan §H2 stage 3) ──────────────────────────────────────────────────
    // The owner's code turns the crowd's inputs into one proposal (server/crowd/custom.js, QuickJS); the shared rules
    // and the robot's safety sit after it. Saved code is checked on a sample crowd first; it goes live only after it
    // passed a replay of the robot's recorded crowd (or the sample crowd) and only when the owner picks it.
    const crowdManage = require('../crowd/manage').createCrowdManage({ domain, hub });
    const mixerApi = () => crowdManage.ready();
    const { presentMixer } = require('../crowd/store');
    r.get('/robots/:id/crowd-mixers', wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { store } = mixerApi();
        const c = crowdManage.crowdOf(robot);
        res.json({ mixers: (await store.list(robot.id)).map(presentMixer), in_use: c.style === 'custom' ? c.mixer || null : null,
            style: c.style || 'mixed', recorded_inputs: hub.crowdRecording(robot.id).length });
    }));
    r.post('/robots/:id/crowd-mixers', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { store, custom } = mixerApi();
        const b = req.body || {};
        const checked = await custom.check(String(b.source || ''));
        if (!checked.ok) fail(422, 'bot.mixer_failed', checked.error);
        const made = await store.create(robot.id, me(req), b);
        res.status(201).json({ mixer: presentMixer(made) });
    }));
    // Try code without saving it: the same replay a saved mixer gets.
    r.post('/robots/:id/crowd-mixers/try', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { custom } = mixerApi();
        const source = String((req.body && req.body.source) || '');
        const checked = await custom.check(source);
        if (!checked.ok) fail(422, 'bot.mixer_failed', checked.error);
        const out = await crowdManage.replayCode(robot, source);
        res.json({ replay: { ...crowdManage.summary(out), trace: out.trace || [] } });
    }));
    r.delete('/robots/:id/crowd-mixers/in-use', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        await crowdManage.stopMixer(robot);
        res.json({ in_use: null, style: 'mixed' });
    }));
    r.put('/robots/:id/crowd-mixers/:mid', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { store, custom } = mixerApi();
        const b = req.body || {};
        if (b.source !== undefined) {
            const checked = await custom.check(String(b.source || ''));
            if (!checked.ok) fail(422, 'bot.mixer_failed', checked.error);
        }
        const updated = await store.update(robot.id, req.params.mid, b);
        if (!updated) fail(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        hub.crowdForgetMixer(robot.id, updated.id);
        res.json({ mixer: presentMixer(updated) });
    }));
    r.delete('/robots/:id/crowd-mixers/:mid', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { store } = mixerApi();
        if (crowdManage.crowdOf(robot).mixer === req.params.mid) await crowdManage.stopMixer(robot);
        if (!(await store.remove(robot.id, req.params.mid))) fail(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        hub.crowdForgetMixer(robot.id, req.params.mid);
        res.status(204).end();
    }));
    r.post('/robots/:id/crowd-mixers/:mid/replay', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const { replay, mixer } = await crowdManage.replayMixer(robot, req.params.mid);
        res.json({ replay, mixer: presentMixer(mixer) });
    }));
    // ── The stage (server/stage/api.js): elements, a game, pictures; the owner, their service or their agent ─────────
    require('../stage/api').stageRoutes(r, { domain, owner, manage, wrap, me, stageGames, stageGallery, robotSnapshot: hub && typeof hub.stageRobot === 'function' ? (id) => hub.stageRobot(id) : null });
    require('../stage/api').stageModuleRoutes(r, { domain, wrap, limit: modulePublish, requireManage: (req, extra) => requireManage(req, extra), identity });
    r.post('/robots/:id/crowd-mixers/:mid/use', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const m = await crowdManage.useMixer(robot, req.params.mid);
        res.json({ in_use: m.id, style: 'custom' });
    }));

    r.post('/robots/:id/routines', manage, wrap(async (req, res) => {
        needAutomation();
        const robot = await owner(req, req.params.id);
        const profile = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const b = req.body || {};
        const made = await routines.create(robot, { subject: req.principal.kind === 'service' ? actedFor(req) : me(req) },
            { name: b.name, source: b.steps, trigger: b.trigger || { type: 'manual' }, enabled: b.enabled !== false }, profile && profile.profile);
        res.status(201).json({ routine: presentRoutine(made) });
    }));
    r.post('/robots/:id/routines/:rid/run', manage, wrap(async (req, res) => {
        needAutomation();
        const robot = await owner(req, req.params.id);
        const routine = await routines.get(req.params.rid);
        if (!routine || routine.robot_id !== robot.id) fail(404, 'bot.routine_not_found', 'no such routine');
        if (!await routines.run(routine.id, { reason: 'api' })) fail(409, 'bot.routine_busy', 'a routine is already running on this robot');
        res.status(202).json({ routine: presentRoutine(await routines.get(routine.id)) });
    }));
    r.delete('/robots/:id/routines/:rid', manage, wrap(async (req, res) => {
        needAutomation();
        const robot = await owner(req, req.params.id);
        if (!await routines.remove(robot.id, req.params.rid)) fail(404, 'bot.routine_not_found', 'no such routine');
        res.status(204).end();
    }));
    r.get('/robots/:id/webhooks', wrap(async (req, res) => {
        needAutomation();
        await ownerOrRead(req, req.params.id);
        res.json({ webhooks: await webhooks.list(req.params.id), events: webhooks.EVENTS });
    }));
    // The secret is in this answer only: a hook's later reads never carry it.
    r.post('/robots/:id/webhooks', manage, wrap(async (req, res) => {
        needAutomation();
        const robot = await owner(req, req.params.id);
        const made = await webhooks.create(robot, { subject: req.principal.kind === 'service' ? actedFor(req) : me(req) }, { url: req.body?.url, events: req.body?.events });
        res.status(201).json({ webhook: made.hook, secret: made.secret });
    }));
    r.delete('/robots/:id/webhooks/:hid', manage, wrap(async (req, res) => {
        needAutomation();
        const robot = await owner(req, req.params.id);
        if (!await webhooks.remove(robot.id, req.params.hid)) fail(404, 'bot.webhook_not_found', 'no such webhook');
        res.status(204).end();
    }));

    // ── Operators ─────────────────────────────────────────────────────────────────────────────────
    r.get('/robots/:id/operators', wrap(async (req, res) => {
        await member(req, req.params.id, ['owner', 'operator']);
        res.json({ operators: await domain.members.list(req.params.id) });
    }));
    // Elements stage 1: the service that may control a robot (Live, sending a deck press as the viewer)
    // asks which role that viewer holds on it. It is the same capability that lets it send the command, and
    // the answer only says what Bot's own gate would already tell it. A person may ask about themself only.
    r.get('/robots/:id/role', wrap(async (req, res) => {
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (req.principal.kind === 'service') {
            if (!apiAuth.granted(req.principal, CAP.control)) fail(403, 'capability.denied', `${CAP.control} not granted`);
            const subject = userSubject(req.query.subject, 'subject');
            return res.json({ subject, role: await domain.members.roleOf(robot.id, subject) });
        }
        fence(req);
        const mine = me(req);
        if (req.query.subject && req.query.subject !== mine) fail(403, 'bot.forbidden', 'you may only ask for yourself');
        return res.json({ subject: mine, role: await domain.members.roleOf(robot.id, mine) });
    }));
    r.post('/robots/:id/operators', manage, wrap(async (req, res) => {
        await owner(req, req.params.id);
        const subject = userSubject(req.body?.subject, 'subject');
        if (subject === (await domain.robots.get(req.params.id)).owner_subject) fail(422, 'bot.invalid_input', 'the owner already owns this robot');
        await domain.members.add(req.params.id, subject, req.body?.role || 'operator', me(req));
        res.status(201).json({ operators: await domain.members.list(req.params.id) });
    }));
    r.delete('/robots/:id/operators/:subject', manage, wrap(async (req, res) => {
        await owner(req, req.params.id);
        await domain.members.remove(req.params.id, userSubject(req.params.subject, 'subject'));
        res.json({ operators: await domain.members.list(req.params.id) });
    }));

    // ── Devices ───────────────────────────────────────────────────────────────────────────────────
    r.get('/robots/:id/devices', wrap(async (req, res) => {
        const { role } = await member(req, req.params.id);
        const rows = await domain.devices.listForRobot(req.params.id);
        // The owner (or a reading service) also gets each online device's drivers and faults, as the owner's Devices
        // card shows them (server/device-drivers.js); an operator or viewer does not read the device's own fault text.
        const report = (d) => (role === 'owner' || role === 'service' ? { driver_report: hub.isOnline(d.id) && hub.deviceState ? driverReport(hub.deviceState(d.id).status) : null } : {});
        res.json({ devices: rows.map((d) => ({ ...domain.present.device(d), online: hub.isOnline(d.id), ...report(d) })) });
    }));
    r.post('/devices/:id/rotate', manage, wrap(async (req, res) => {
        fence(req);
        const d = await domain.devices.get(req.params.id);
        if (!d) fail(404, 'bot.device_not_found', 'no such device');
        await owner(req, json(d.robot_ids, [])[0]);
        if (d.node_principal) {
            // A Network-paired machine rotates its credential with Network itself; Bot only asks it to.
            if (d.revoked_at) fail(404, 'bot.device_not_found', 'no live device');
            const sent = hub.sendToDevice(d.id, { type: 'rotate' });
            return res.json({ device: domain.present.device(d), sent });
        }
        const rotated = await domain.devices.rotate(req.params.id);
        res.json({ device: domain.present.device(rotated.device), credential: rotated.credential, ...domain.present.video(rotated) });
    }));
    r.post('/devices/:id/revoke', manage, wrap(async (req, res) => {
        fence(req);
        const d = await domain.devices.get(req.params.id);
        if (!d) fail(404, 'bot.device_not_found', 'no such device');
        await owner(req, json(d.robot_ids, [])[0]);
        const revoked = await domain.devices.revoke(req.params.id);
        // A Network-paired machine is revoked on Network too (Bot never binds that principal again either way),
        // and the publish key it holds on OpenRestream is revoked with its live session ended.
        let networkError = null;
        if (d.node_principal) await domain.devices.revokeNode(d.node_principal).catch((e) => { networkError = e; });
        await domain.devices.revokeVideo(req.params.id).catch((e) => { networkError = networkError || e; });
        hub.closeDevice(req.params.id, 'revoked');   // revocation disconnects the device at once
        if (networkError) throw networkError;          // revoked here; the owner retries for Network or OpenRestream
        res.json({ device: domain.present.device(revoked) });
    }));

    // ── Streaming (the owner's OpenRestream toggles, read from OpenRestream; Bot stores no copy) ───────────────
    // Reading is a member read, like GET /robots/:id. Changing is the owner's alone (`manage`, not
    // `control`): whether a robot's camera is recorded or shown on the owner's channel is their call.
    r.get('/robots/:id/streaming', wrap(async (req, res) => {
        await member(req, req.params.id);
        res.json(await domain.streaming.get(req.params.id));
    }));
    r.post('/robots/:id/streaming', manage, wrap(async (req, res) => {
        const robot = await owner(req, req.params.id);
        const subject = req.principal.kind === 'user' ? me(req) : userSubject(req.headers['x-ov-subject'] || req.body?.owner, 'subject');
        res.json(await domain.streaming.set(req.params.id, { subject, kind: req.principal.kind }, { to: req.body?.to, on: req.body?.on }));
    }));

    // ── A Drive ticket for an embedded panel (server/control-tickets.js) ───────────────────────────
    // The page that frames a robot's panel (a Live channel bound to it) asks for a person who is signed in there: the
    // frame cannot see an openvibe.bot session, and the popup Drive took (its own sign-in) was a step too many. The
    // ticket names this person and robot, lasts two minutes and is used once; the join that redeems it still decides
    // what they may do by their role, exactly as the popup's ticket.
    r.post('/robots/:id/control-ticket', commandControl, wrap(async (req, res) => {
        requireControlCap(req);
        const subject = actedFor(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        // A robot everyone drives at once (crowd): anyone signed in on the page steers with the crowd as themselves (12-03:
        // they were left a signed-out guest, unnamed, and the page's keys and gamepad never reached the panel).
        // A public robot with an open stage (a game, a scoreboard): anyone signed in on the page plays it as themselves,
        // as a viewer, who has no robot commands (realtime.js onJoin gives both the same role).
        const role = (await domain.members.roleOf(robot.id, subject)) || (robot.access_policy === 'queue' ? 'queue' : null)
            || (robot.access_policy === 'crowd' ? 'crowd' : null)
            || (robot.embed_public && await hub.stageOpen(robot.id) ? 'viewer' : null);
        if (!role) fail(403, 'bot.not_an_operator', 'the owner decides who may drive this robot');
        const t = hub.issueControlTicket({ kind: 'user', subject }, robot.id);
        if (!t) fail(503, 'bot.busy', 'try again in a moment');
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ticket: t.ticket, robot_id: robot.id, role, expires_in: t.expires_in });
    }));

    // ── Commands (the /control gate over HTTP: a service forwards a bound channel's chat commands) ─
    // The same onOperatorCommand path as the /control socket — the gate, the audit and the per-subject
    // idempotency key are shared. `id` is that idempotency key; a repeated id is answered from the cache.
    // The line from outside the panel (11-23: "!drive" in a Live channel's chat): a person (or a service acting for one,
    // bot.robot.control + X-OV-Subject, like Live forwarding chat) joins or leaves a queue robot's line. Signed-in
    // people only; a robot that is not a queue answers bot.not_a_queue. → the person's own view of the line.
    r.post('/robots/:id/queue/:action(join|leave)', commandControl, wrap(async (req, res) => {
        requireControlCap(req);
        const subject = actedFor(req);
        if (!/^usr_/.test(String(subject || ''))) fail(401, 'bot.sign_in', 'Sign in to take a turn driving this robot.');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (robot.access_policy !== 'queue') fail(409, 'bot.not_a_queue', 'This robot does not take turns: its owner decides who drives.');
        const queue = req.params.action === 'join' ? await domain.queue.join(robot.id, subject) : await domain.queue.leave(robot.id, subject);
        if (hub) hub.broadcast(robot.id);
        res.json({ robot_id: robot.id, queue });
    }));
    // The stage from a bound channel's chat (12-03): OpenVibe.Live forwards a viewer's !word (bot.robot.control +
    // X-OV-Subject, like the commands below). A poll's vote (!1 .. !6, an answer's word) or a stage button's chat word
    // (!feed), with the same rules as on the stream: the owner's tools for the owner and Mods, time-outs kept.
    // → { handled, ok, message }; handled false: the word is not the stage's (Live presses the robot's button instead).
    r.post('/robots/:id/stage/chat', commandControl, wrap(async (req, res) => {
        requireControlCap(req);
        // A Kick, Twitch or YouTube viewer through OpenVibe.Live's chat relay (12-10, Maticus's write-up): no OpenVibe
        // account, so a guest player named by platform and name. They reach the game's own words only (never a poll or a
        // placed button), and only where the owner lets guests play the game. Only a service (Live) names one.
        const relay = req.body && req.body.relay;
        if (relay && typeof relay === 'object' && req.principal.kind === 'service' && !req.headers['x-ov-subject']) {
            const platform = String(relay.platform || '').toLowerCase();
            const name = String(relay.name || '').trim().slice(0, 40);
            const slug = name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
            if (!/^[a-z]{2,12}$/.test(platform) || !slug) fail(422, 'bot.invalid_input', 'a relay viewer: a platform and a name');
            const word = String((req.body && req.body.word) || '').replace(/^!/, '').toLowerCase();
            if (!/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(word)) fail(422, 'bot.invalid_input', 'a chat word: letters, digits, - _ or .');
            const robot = await domain.robots.get(req.params.id);
            if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
            if (!stageGames) return res.json({ handled: false });
            const playerId = `rly_${platform}_${slug}`;
            const timeouts = domain.moderation ? domain.moderation.list(robot.id) : {};
            const viewer = { robotId: robot.id, playerId, name, guest: true, role: 'viewer', signedIn: false, relay: platform,
                timedOut: !!(timeouts && timeouts[playerId]) };
            return res.json(await stageGames.chatGame(viewer, word));
        }
        const subject = actedFor(req);
        if (!/^usr_/.test(String(subject || ''))) fail(401, 'bot.sign_in', 'Sign in to use the stream\'s commands.');
        const word = String((req.body && req.body.word) || '').replace(/^!/, '').toLowerCase();
        if (!/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(word)) fail(422, 'bot.invalid_input', 'a chat word: letters, digits, - _ or .');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!stageGames) return res.json({ handled: false });
        let role = await domain.members.roleOf(robot.id, subject);
        if (robot.owner_subject === subject) role = 'owner';
        const timeouts = domain.moderation ? domain.moderation.list(robot.id) : {};
        const viewer = { robotId: robot.id, playerId: subject, name: (req.body && typeof req.body.name === 'string' ? req.body.name.slice(0, 40) : '') || 'Someone',
            guest: false, role: role || 'viewer', signedIn: true, timedOut: !!(timeouts && timeouts[subject]) };
        res.json(await stageGames.chat(viewer, word));
    }));
    r.post('/robots/:id/commands', commandControl, wrap(async (req, res) => {
        requireControlCap(req);
        const subject = actedFor(req);
        // S7: the agent stream's own chat never drives a robot. Chat's bound-channel commands keep their existing
        // path (a viewer's role); an S5/S6 call that names the agent-stream surface is refused before the gate.
        const surface = String((req.body && req.body.surface) || req.get('x-ov-surface') || '');
        if (surface === 'agent-stream' && /(^|:)chat$/.test(String(req.principal.sub || ''))) {
            fail(403, 'bot.chat_cannot_drive', 'Only the owner\'s agent drives a robot from an agent stream; chat cannot');
        }
        // The owner's agent (OpenVibe.Actor) drives only a robot its owner opened to it, and only as that owner.
        if (req.principal.kind === 'service' && AGENT_SERVICES.has(req.principal.sub)) {
            const robot = await domain.robots.get(req.params.id);
            if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
            if (!robot.agent_control) fail(403, 'bot.agent_not_allowed', 'the owner has not let their agent drive this robot');
            if (subject !== robot.owner_subject) fail(403, 'bot.agent_not_allowed', 'an agent drives a robot only for its owner');
        }
        const principal = req.principal.kind === 'service' ? { ...req.principal, subject } : req.principal;
        const result = await hub.operatorCommand(req.params.id, principal, subject, {
            id: req.body?.id, kind: req.body?.kind, value: req.body?.value, ms: req.body?.ms,
        });
        // S7: after Bot's own gate answered, the command is also a step on the agent's stream. A recording failure
        // never changes the command's answer.
        try {
            const robot = await domain.robots.get(req.params.id);
            await agentSteps.record(domain.db, {
                robot, subject, streamId: (req.body && req.body.agent_stream_id) || req.get('x-ov-agent-stream') || null,
                body: req.body || {}, result,
            });
        } catch (err) { console.warn('[Bot] agent step:', err && err.message); }
        if (result.result === 'refused') fail(commandRefusalStatus(result.code), result.code, result.reason || null);
        res.json({ robot_id: req.params.id, ...result });
    }));

    // Speech on a robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets read outloud
    // off that … the speech should come from openvibe.live site since users equip their voices"). OpenVibe.Live sends
    // its channel's chat TTS, the clip Chat made in the voice each person equipped, to the robot the channel is bound
    // to, for the channel's owner (X-OV-Subject). Only a service does, and only for the robot's owner or a Mod of it:
    // another channel that embeds the robot never speaks on it. The robot plays the clips in order (hub.speak).
    const SPEECH_MAX_B64 = 1000 * 1024;
    const SPEECH_MIME_RE = /^audio\/[a-z0-9.+-]{1,30}$/;
    r.post('/robots/:id/speech', commandControl, wrap(async (req, res) => {
        if (req.principal.kind !== 'service') fail(403, 'bot.forbidden', 'speech comes from the channel the robot is bound to');
        requireControlCap(req);
        const subject = actedFor(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        const role = await domain.members.roleOf(robot.id, subject);
        if (role !== 'owner' && role !== 'mod') fail(403, 'bot.forbidden', 'only the channel of the robot\'s owner or a Mod speaks on it');
        const b = req.body || {};
        // { skip: true }: a Mod skipped or cleared the channel's TTS; the robot stops the clip it is playing.
        if (b.skip === true) {
            const skipped = hub.speak(robot.id, subject, { skip: true });
            if (skipped.result === 'refused') fail(commandRefusalStatus(skipped.code), skipped.code, skipped.reason || null);
            return res.json({ robot_id: robot.id, ...skipped });
        }
        const audio = typeof b.audio_b64 === 'string' ? b.audio_b64 : '';
        if (!audio || audio.length > SPEECH_MAX_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) fail(422, 'bot.invalid_input', `audio_b64 must be base64, at most ${SPEECH_MAX_B64} characters`);
        const mime = String(b.mime || 'audio/mpeg').split(';')[0].trim().toLowerCase();
        if (!SPEECH_MIME_RE.test(mime)) fail(422, 'bot.invalid_input', 'mime must be an audio type');
        // The words, for the robot's log only (the Link takes 1 to 1000 bytes); the clip is what plays.
        const text = (typeof b.text === 'string' ? b.text : '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'speech';
        const from = typeof b.from === 'string' ? b.from.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) : '';
        const id = typeof b.id === 'string' ? b.id.slice(0, 64) : null;
        const result = hub.speak(robot.id, subject, { id, text, audio_b64: audio, mime, from });
        if (result.result === 'refused') fail(commandRefusalStatus(result.code), result.code, result.reason || null);
        res.json({ robot_id: robot.id, ...result });
    }));

    // ── A person's own computer (the Link's computer plugin, plan T14/T17) ─────────────────────────────
    // The machine's owner, or their agent (an agent service with bot.computer.control, acting for that owner) where the
    // owner turned "Let my agent use this computer" on. What may happen there is the owner's level on the machine.
    async function computerMachine(req, { agentNeedsOptIn = true, kind = null } = {}) {
        const subject = actedFor(req);
        const svc = req.principal.kind === 'service' ? MACHINE_SERVICES[req.principal.sub] : null;
        if (req.principal.kind === 'service') {
            if (!svc) fail(403, 'bot.forbidden', 'a machine is used by its owner, their agent and their watches only');
            const cap = svc.cap || CAP.computer;
            if (!apiAuth.granted(req.principal, cap)) fail(403, 'capability.denied', `${cap} not granted`);
            if (kind != null && svc.kinds && !svc.kinds.has(String(kind))) fail(403, 'bot.forbidden', `${req.principal.sub} may send ${[...svc.kinds].join(', ')} only`);
            if (String(kind) === AI_KIND && !(svc.kinds && svc.kinds.has(AI_KIND))) fail(403, 'bot.forbidden', 'a model on a person\'s machine runs for OpenVibe.AI and the owner only');
        }
        const device = await domain.devices.get(String(req.params.id || '').slice(0, 64));
        const ownerSubject = device && !device.revoked_at ? await domain.devices.ownerOf(device) : null;
        if (!ownerSubject || ownerSubject !== subject) fail(404, 'bot.device_not_found', 'no such machine of yours');
        // Only after the owner check above, and never using the community opt-in below.
        // The ordinary own-use switch and bot.command validation still apply.
        if (kind === AI_KIND && typeof req.body?.value?.input === 'string' && !offersSpeech(aiOf(device.capabilities), req.body.value)) {
            fail(403, 'bot.agent_not_allowed', 'This computer does not offer that private read-aloud voice.');
        }
        // A community run is the machine's own offer to the network, which is its own opt-in; anything else AI asks
        // of it (the owner's own models) still needs "Let my AI use this computer's models". A community run needs the
        // offer itself: the own-use switch never lets other people's requests in (the sharing row says Off then).
        const community = Boolean(svc && svc.community && req.body && req.body.value && typeof req.body.value.model === 'string' && req.body.value.model.startsWith('community/'));
        if (agentNeedsOptIn && svc && (community ? !communityAi(device.capabilities) : !device[svc.flag])) {
            fail(403, 'bot.agent_not_allowed', community ? 'the owner has not offered this computer\'s models to the network' : svc.off);
        }
        return { device, subject };
    }
    const machineOut = (device) => {
        const st = hub.deviceState(device.id);
        // Live first; offline, what the machine last declared (so its owner still sees and can turn off
        // what it was allowed to do while it is away).
        const offered = hub.computerOf(device.id) || computerCaps(device.capabilities);
        const sensors = st.telemetry && st.telemetry.sensors && typeof st.telemetry.sensors === 'object' ? st.telemetry.sensors : {};
        const pick = (cap) => (offered && offered[cap] && typeof offered[cap] === 'object' ? offered[cap] : null);
        // The Link's ai.uses leaves only as ai_uses (below), checked: its raw sentences may say where prompts go.
        const ai = pick('ai');
        const aiOut = ai && 'uses' in ai ? (({ uses, ...rest }) => rest)(ai) : ai;
        return {
            id: device.id, name: device.name || null, online: !!st.online, agent_computer: !!device.agent_computer, ai_models: !!device.ai_models, watch_probe: !!device.watch_probe,
            shared_desks: !!device.shared_desks,
            // 2026-11-14 (Link v0.65.0): whole desktops lent to other people's agents, and other people's jobs.
            shared_desktops: !!device.shared_desktops,
            shared_jobs: !!device.shared_jobs,
            // Whose jobs may use its internet connection (../machine-network.js): 'owner' unless its owner chose 'everyone'.
            network_for: require('../machine-network').networkFor(device),
            // The job worker as the Link last reported it: its classes, whether it serves other people and its egress.
            worker: workerOut(device.capabilities),
            // What the machine is (Link v0.66): its OS, CPU, memory, GPUs, disk and virtualization, and one line of it.
            specs: json(device.specs, null),
            specs_words: require('../machine-specs').words(json(device.specs, null)),
            specs_at: device.specs_at ? new Date(device.specs_at).toISOString() : null,
            // What the machine does for the network (plan L34): the roles the owner gave it. The catalogue is
            // server/machine-roles.js; the Link reads them on its next check-in.
            roles: json(device.roles, []),
            // The machine's kind, its operating system and the OpenVibe Link's version, as the Link last said.
            kind: device.kind || null,
            os: (st.status && typeof st.status.os === 'string' && st.status.os) || null,
            node_version: device.agent_version || null,
            last_seen_at: device.last_seen ? new Date(device.last_seen).toISOString() : null,
            // The machine's id on Network (`lnk_…`) and the OpenVibe Link's name for it, so a caller that knows the
            // machine from Network (Codes' fleet, a Run pin) finds this row (Codes C9c).
            node_id: device.node_principal || null,
            // What its coding agents have left, as its Link last reported it, and when Bot stored that reading
            // (Codes C9c). null: the machine has reported none (no OpenVibe.Codes runner, or no reading yet).
            fleet: json(device.fleet, null),
            fleet_at: device.fleet_at ? new Date(device.fleet_at).toISOString() : null,
            // Voice: `on` is the owner's switch in the database; `listening` is the truth now — the switch on, the
            // machine connected and not stopped. `openvibe-link stop` closes the mic but keeps the socket open and
            // reports `estop_state latched:true` (st.stopped); a quit, crash or heartbeat timeout takes it offline (a
            // timeout only until its next frame on the same socket). Either way it is not listening though the switch is
            // still on: a dot must key on `listening`, never `on`.
            voice: { on: !!device.voice_on, listening: !!device.voice_on && !!st.online && !st.stopped, call_word: device.call_word || DEFAULT_CALL_WORD },
            computer: offered ? {
                level: typeof sensors.computer_level === 'string' ? sensors.computer_level : ((pick('files') || pick('terminal') || pick('screen') || {}).level || null),
                terminal: pick('terminal'), files: pick('files'), screen: pick('screen'), probe: pick('probe'), input: pick('input'), browser: pick('browser'), desk: pick('desk'), ai: aiOut,
                waiting: Number.isInteger(sensors.computer_waiting) ? sensors.computer_waiting : null,
                // Desks running now (the Link's telemetry): where an agent's next desk has room (Desks plan D6, placement).
                desks_running: Number.isInteger(sensors.computer_desks) ? sensors.computer_desks : null,
                // Whether its screen is being shown right now (the Link's telemetry, as the deleted page read it): the
                // hub offers Watch instead of Show when it is live.
                screen_stream: sensors.computer_screen_stream === 'live' ? 'live' : 'off',
                // How fast its last model answered there (Link v0.29.0's ai plugin): for choosing where a model runs.
                ai_speed: typeof sensors.ai_tokens_per_s === 'number' && sensors.ai_tokens_per_s > 0 && typeof sensors.ai_model === 'string'
                    ? { model: sensors.ai_model.slice(0, 120), tokens_per_s: sensors.ai_tokens_per_s } : null,
                // Own use, sharing and the desktop as three separate rows (plan card 15 AW-03, Link's ai.uses), each with
                // the Link's own sentence; a state only from a current reading. null: the Link does not report them.
                ai_uses: aiUses(ai, sensors, { online: !!st.online, at: st.telemetry_at }, now()),
            } : null,
        };
    };
    /**
     * What the machine is doing right now (plan L34: the hub shows it): its Codes jobs, its desks, the local models
     * it serves and the robots it drives. Only what is true now: a machine that is offline runs nothing.
     */
    const machineRunning = async (device) => {
        const st = hub.deviceState(device.id);
        // Live first; offline, what the machine last declared (so its owner still sees and can turn off
        // what it was allowed to do while it is away).
        const offered = hub.computerOf(device.id) || computerCaps(device.capabilities);
        const sensors = st.telemetry && st.telemetry.sensors && typeof st.telemetry.sensors === 'object' ? st.telemetry.sensors : {};
        const ai = offered && offered.ai && typeof offered.ai === 'object' ? offered.ai : null;
        const out = [];
        if (st.online) {
            const jobs = await domain.machines.runningJobs(device.id);
            if (jobs > 0) out.push({ kind: 'codes.jobs', count: jobs });
            const desks = Number.isInteger(sensors.computer_desks) ? sensors.computer_desks : await domain.deskLeases.count(device.id);
            if (desks > 0) out.push({ kind: 'desks', count: desks });
            const models = ai && Array.isArray(ai.models) ? ai.models.length : 0;
            if (models > 0) out.push({ kind: 'models', count: models, label: ai.model || undefined });
            const robots = json(device.robot_ids, []).length;
            if (robots > 0) out.push({ kind: 'robots', count: robots });
        }
        return out;
    };
    /** The machine as the hub sees it: everything machineOut says, and what it does right now. */
    const machineView = async (device) => ({ ...machineOut(device), running: await machineRunning(device) });
    // The person's machines (theirs or their robots'); an agent sees only those whose owner let it use them.
    r.get('/machines', wrap(async (req, res) => {
        const subject = actedFor(req, req.query.owner);
        const svc = req.principal.kind === 'service' ? MACHINE_SERVICES[req.principal.sub] : null;
        // The network's hub (plan L34): it fronts Bot for the person and names them in X-OV-Subject. It is the
        // network's own service: no other one may list a person's machines as them.
        const hubService = req.principal.kind === 'service' && req.principal.sub === HUB_SERVICE && apiAuth.granted(req.principal, CAP.machine);
        // Codes' spare-usage planner reads them for the person, read-only (bot.machine.read, Contracts 0.455.0).
        const reader = req.principal.kind === 'service' && MACHINE_READERS.has(req.principal.sub);
        if (req.principal.kind === 'service') {
            if (!svc && !hubService && !reader) fail(403, 'bot.forbidden', 'machines are listed for their owner, their agent, their watches, their AI, the network\'s hub and the spare-usage planner');
            // Each service with its own capability: OpenVibe.AI lists those whose models the owner's AI may use
            // (a node credential with machine `any`, contracts 0.221.0).
            const cap = svc ? (svc.cap || CAP.computer) : hubService ? CAP.machine : CAP.machineRead;
            if (!apiAuth.granted(req.principal, cap)) fail(403, 'capability.denied', `${cap} not granted`);
        }
        const rows = await domain.machines.list(subject);
        const mine = svc ? rows.filter((d) => d[svc.flag]) : rows;
        res.json({ machines: await Promise.all(mine.map((d) => machineView(d))) });
    }));
    r.get('/machines/:id/computer', wrap(async (req, res) => {
        const { device } = await computerMachine(req);
        res.json({ machine: machineOut(device) });
    }));
    // One exec, fs or screen command, answered with the machine's answer in `data` (bot.command-result@1). A repeated
    // id answers its first result without data; an `ask`-level machine answers once its owner approves it there.
    r.post('/machines/:id/commands', commandControl, wrap(async (req, res) => {
        const { device, subject } = await computerMachine(req, { kind: req.body?.kind });
        // A desk leased to a Run session is the session's alone (desk-leases.js): its machine's own routes never reach it.
        const v = req.body && req.body.value && typeof req.body.value === 'object' ? req.body.value : {};
        const named = req.body?.kind === 'desk' ? (typeof v.desk === 'string' ? v.desk : 'private') : (typeof v.desk === 'string' ? v.desk : 'main');
        if (/^desk-/.test(named) && await domain.deskLeases.get(device.id, named)) fail(409, 'bot.desk_leased', 'that desk is held by an OpenVibe.Run session');
        const principal = req.principal.kind === 'service' ? { ...req.principal, subject } : req.principal;
        const result = await hub.machineCommand(device.id, principal, subject, { id: req.body?.id, kind: req.body?.kind, value: req.body?.value, ms: req.body?.ms });
        if (result.result === 'refused') return http.sendProblem(res, commandRefusalStatus(result.code), result.code, {
            detail: result.reason || null, ctx: req.ov, extra: { delivery: result.delivery, retry: result.retry },
        });
        res.json({ machine_id: device.id, ...result });
    }));
    // Network's relay of an agent task to a machine's own agent (Contracts 0.409.0, agent.task@1). Network already
    // checked the sender's agent and any machine grant; Bot only checks the machine is the person's and hands the
    // frame to its Link. The Link queues it for the local agent and answers with agent.task_result on the socket.
    r.post('/machines/:id/relay', commandControl, wrap(async (req, res) => {
        if (req.principal.kind !== 'service') fail(403, 'bot.forbidden', 'a machine relay is a service-to-service call');
        if (!apiAuth.granted(req.principal, CAP.relay)) fail(403, 'capability.denied', `${CAP.relay} not granted`);
        if (req.body?.type !== 'agent.task') fail(422, 'bot.invalid_input', 'only an agent.task is relayed');
        const subject = actedFor(req);
        const device = await domain.devices.get(String(req.params.id || '').slice(0, 64));
        const ownerSubject = device && !device.revoked_at ? await domain.devices.ownerOf(device) : null;
        if (!ownerSubject || ownerSubject !== subject) fail(404, 'bot.device_not_found', 'no such machine of yours');
        if (!hub.deliverAgentTask(device.id, req.body?.task)) fail(409, 'bot.device_offline', 'the machine is offline or the task has no valid id');
        res.status(201).json({ machine_id: device.id, delivered: true });
    }));
    // Who has a desk right now (Desks plan D4): an agent that asked its person to take over a step (a sign-in, a
    // CAPTCHA, a payment) waits for them to take it, then to stop. Read only; the person's own input is what moves it.
    r.get('/machines/:id/desk-turn', commandControl, wrap(async (req, res) => {
        const { device } = await computerMachine(req);
        const desk = typeof req.query.desk === 'string' && /^(main|private|desk-[a-z0-9][a-z0-9-]{0,23})$/.test(req.query.desk) ? req.query.desk : null;
        if (!desk) fail(422, 'bot.invalid_input', 'desk is main, private or desk-<name>');
        res.set('Cache-Control', 'no-store');
        res.json({ machine_id: device.id, desk, ...hub.deskTurn(device.id, desk) });
    }));
    // The live screen (plan T14): the machine's owner watches it on their own private stream, signed in as
    // themselves, or the network's hub acting for them from their own session (plan L34). Never an agent, a watch
    // or an app: screen_stream is not a bot.command@1 kind, and only these routes send it.
    const screenOwner = async (req) => {
        if (req.principal.kind === 'user') return { ...(await computerMachine(req, { agentNeedsOptIn: false })), principal: req.principal };
        const { device, subject } = await hubMachine(req);
        return { device, subject, principal: { kind: 'user', sub: subject } };
    };
    r.post('/machines/:id/screen', manage, wrap(async (req, res) => {
        const { device, subject, principal } = await screenOwner(req);
        const out = await machineScreen.start(device, subject, principal, { seconds: req.body?.seconds, fps: req.body?.fps, desk: req.body?.desk, live: req.body?.live === true });
        res.status(201).json({ machine_id: device.id, ...out });
    }));
    r.get('/machines/:id/screen', wrap(async (req, res) => {
        const { device, subject } = await screenOwner(req);
        res.set('Cache-Control', 'no-store');
        res.json({ machine_id: device.id, ...(await machineScreen.state(device, subject)) });
    }));
    r.delete('/machines/:id/screen', manage, wrap(async (req, res) => {
        const { device, subject, principal } = await screenOwner(req);
        res.json({ machine_id: device.id, ...(await machineScreen.stop(device, subject, principal)) });
    }));
    // The owner's own mouse or keyboard on the screen shown now ("Take over", Desks plan D4), as the deleted page
    // did: sent as the owner, so Bot's person-first rule holds an agent off the screen while they use it.
    r.post('/machines/:id/screen/input', manage, wrap(async (req, res) => {
        const { device, subject } = await screenOwner(req);
        res.json({ machine_id: device.id, ...(await machineScreen.input(device, subject, req.body || {})) });
    }));
    // "Take over" / "Give back" the desk on show (plan item 22): the agent's browser steps there wait while the person
    // holds it. As the owner only (screen_stream is not a bot.command@1 kind); the machine checks the desk is on show.
    r.post('/machines/:id/screen/hold', manage, wrap(async (req, res) => {
        const { device, subject, principal } = await screenOwner(req);
        const desk = req.body?.desk == null ? undefined : String(req.body.desk);
        res.json({ machine_id: device.id, ...(await machineScreen.hold(device, subject, principal, req.body?.take, { desk })) });
    }));
    // Official or community (12-13, the owner: "only owner rank should be able to mark a node official"). An official
    // machine is OpenVibe's own: Run places everyone's work there by default; a community machine only takes the work of
    // people who chose to use community machines.
    r.put('/machines/:id/official', manage, wrap(async (req, res) => {
        if (req.principal.kind !== 'user') fail(401, 'bot.sign_in', 'sign in to do that');
        if (!req.principal.owner) fail(403, 'bot.owner_only', 'Only the owner marks a machine official.');
        if (typeof (req.body && req.body.official) !== 'boolean') fail(422, 'bot.invalid_input', 'official is true or false');
        const device = await domain.devices.get(String(req.params.id || '').slice(0, 64));
        if (!device || device.revoked_at) fail(404, 'bot.not_found', 'no such machine');
        const row = await domain.machines.setOfficial(device.id, req.body.official, req.principal.subject);
        res.json({ machine_id: row.id, official: row.official, official_at: row.official_at, official_by: row.official_by });
    }));
    // The machines that serve other people, for anyone (how-it-works pages, Run, the hub): official ones by name, a
    // community one never names its owner or its own name, only what it lends and how big it is. No address, no LAN.
    r.get('/nodes', wrap(async (req, res) => {
        const rows = await domain.machines.listSharedNodes();
        const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        const at = now();
        const nodes = rows.map((d, i) => {
            const s = json(d.specs, {}) || {};
            const online = !!(hub && hub.isOnline && hub.isOnline(d.id));
            const lends = [...(d.shared_desks ? ['browser desks'] : []), ...(d.shared_desktops ? ['desktops'] : []), ...(d.shared_jobs ? ['jobs'] : []),
                ...(d.ai_models ? ['AI models'] : [])];
            return {
                id: d.official ? d.id : `community-${i + 1}`, name: d.official ? (d.name || 'OpenVibe machine') : 'Community machine',
                official: !!d.official, official_since: d.official ? d.official_at : null, online,
                // Each coding agent's Ready or why not (plan 49), on OpenVibe's own machines only: a community machine's
                // agents sign in to its owner's accounts, and their limits are that person's business.
                agent_readiness: d.official ? readiness(json(d.fleet, null), { checkedAt: d.fleet_at, online, now: at }) : null,
                lends, roles: Array.isArray(json(d.roles, [])) ? json(d.roles, []) : [],
                specs: {
                    cpu: s.cpu && s.cpu.model ? String(s.cpu.model).replace(/\s+/g, ' ').slice(0, 80) : null, cores: n(s.cpu && s.cpu.cores), threads: n(s.cpu && s.cpu.threads),
                    memory_gb: s.memory_mb ? Math.round(Number(s.memory_mb) / 102.4) / 10 : null, disk_gb: n(s.disk_total_gb),
                    gpus: Array.isArray(s.gpus) ? s.gpus.map((g) => [g.vendor, g.model].filter(Boolean).join(' ').slice(0, 80)).slice(0, 4) : [],
                    arch: s.arch || null, os: s.os_name || null, virtual: s.virtualization || null,
                },
            };
        });
        const count = (f) => nodes.filter(f).length;
        res.set('Cache-Control', 'public, max-age=30');
        res.json({ nodes, counts: { official: count((x) => x.official), community: count((x) => !x.official), online_official: count((x) => x.official && x.online),
            online_community: count((x) => !x.official && x.online) }, as_of: new Date(at).toISOString() });
    }));
    // The owner lets their watches probe from the machine, or stops them (never Watch itself). The network's hub
    // does the same for the person from their own session (plan L34), never for an app acting for them.
    r.post('/machines/:id/watch-probe', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        const updated = await domain.machines.setWatchProbe(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner lets Vibe answer their voice on the machine, with a call word, or stops it (never an agent or another
    // service). The network's hub does the same for the person from their own session (2026-11-12: the machine card).
    r.post('/machines/:id/voice', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        const word = req.body.call_word == null ? null : validCallWord(req.body.call_word);
        if (req.body.call_word != null && !word) fail(422, 'bot.invalid_input', 'a call word is 1 to 4 words, 3 to 40 characters, with one word of three letters or more');
        const updated = await domain.machines.setVoice(device.id, req.body.on, word);
        if (hub && hub.machineChanged) await hub.machineChanged(updated);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner lets their AI run models on this machine, or stops it (never the AI itself). The network's hub does the
    // same for the person from their own session (2026-11-12: the machine card).
    r.post('/machines/:id/ai-models', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        const updated = await domain.machines.setAiModels(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner lends this machine's desks to agents other people run, or stops (never an agent or another service). A
    // machine may lend them only where its Link keeps every desk in its own sandbox (installed with --desk-host
    // --shared): browser desks with the public internet only, nothing of the machine itself. Desk leases check it again
    // for every session (desk-leases.js usable()). Until 2026-11-12 nothing could set it but the database.
    r.post('/machines/:id/shared-desks', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        if (req.body.on) {
            const offered = hub.computerOf(device.id) || computerCaps(device.capabilities);
            if (!(offered && offered.desk && offered.desk.isolation === 'sandbox')) {
                fail(409, 'bot.desks_not_sandboxed', 'this computer does not keep each desk in a sandbox of its own, so it cannot lend them; set it up again as a shared desk host (openvibe-link install --desk-host --shared)');
            }
        }
        const updated = await domain.machines.setSharedDesks(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner lends this machine's whole desktops to other people's agents, or stops (2026-11-14). Only where its
    // Link lends desktops, each one a display, a window manager, a browser and a terminal inside its own sandbox
    // (OpenVibe.Link v0.65.0, installed with --desk-host --shared --desktops). Desk leases check it again per session.
    r.post('/machines/:id/shared-desktops', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        if (req.body.on) {
            const offered = hub.computerOf(device.id) || computerCaps(device.capabilities);
            const desk = offered && offered.desk;
            if (!(desk && desk.isolation === 'sandbox' && Array.isArray(desk.kinds) && desk.kinds.includes('desktop'))) {
                fail(409, 'bot.desktops_not_lent', 'this computer does not lend desktops: set it up again as a shared desk host that lends them (openvibe-link install --desk-host --shared --desktops, OpenVibe Link v0.65 or later)');
            }
        }
        const updated = await domain.machines.setSharedDesktops(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner lets other people's jobs run here, coding tasks and agents, or stops (2026-11-14). Only where the
    // machine's job worker serves other people (worker.serve_others, OpenVibe.Link v0.65.0: the same sandbox, never the
    // owner's sign-ins). The dispatcher checks both again for every job (jobs/dispatch.js).
    r.post('/machines/:id/shared-jobs', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        if (req.body.on) {
            const w = workerOut(device.capabilities);
            if (!(w && w.serve_others && w.classes.length)) {
                fail(409, 'bot.worker_not_shared', 'this computer\'s job worker does not serve other people: set it up again with openvibe-link install --worker --serve-others (OpenVibe Link v0.65 or later)');
            }
        }
        const updated = await domain.machines.setSharedJobs(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));
    // Whose jobs may use the machine's internet connection (server/machine-network.js): its owner's choice, 'owner' (only
    // their own jobs) or 'everyone'. The dispatcher and the desk leases read it again for every hand-out.
    r.post('/machines/:id/network-for', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        const choice = req.body && req.body.network_for;
        if (!require('../machine-network').CHOICES.includes(choice)) fail(422, 'bot.invalid_input', 'network_for is owner or everyone');
        const updated = await domain.machines.setNetworkFor(device.id, choice);
        res.json({ machine: machineOut(updated) });
    }));
    // The owner turns their agent's use of the machine on or off (never the agent itself). The network's hub does
    // the same for the person from their own session (plan L34), never for an app acting for them.
    r.post('/machines/:id/agent-computer', manage, wrap(async (req, res) => {
        const { device } = req.principal.kind === 'user' ? await computerMachine(req, { agentNeedsOptIn: false }) : await hubMachine(req);
        if (typeof req.body?.on !== 'boolean') fail(422, 'bot.invalid_input', 'on is true or false');
        const updated = await domain.machines.setAgentComputer(device.id, req.body.on);
        res.json({ machine: machineOut(updated) });
    }));

    // ── A watch link to a machine's desk (plan L55) ─────────────────────────────────────────────────
    // The link shows the desk the agent works on, live, inside a chat turn: https://openvibe.bot/screen/<token>.
    // The page needs no sign-in (the token is the credential) and may sit in a frame on openvibe.chat or
    // openvibe.actor. It ends in minutes, and it is the owner's own link: the machine is the one the subject owns.
    r.post('/machines/:id/watch-links', watchLink, wrap(async (req, res) => {
        const subject = actedFor(req);
        if (req.principal.kind === 'service') {
            if (!WATCH_LINK_SERVICES.has(req.principal.sub)) fail(403, 'bot.forbidden', 'watch links are for the owner\'s agent');
            if (!apiAuth.granted(req.principal, CAP.watchLink)) fail(403, 'capability.denied', `${CAP.watchLink} not granted`);
        }
        const device = await domain.devices.get(String(req.params.id || '').slice(0, 64));
        const ownerSubject = device && !device.revoked_at ? await domain.devices.ownerOf(device) : null;
        // 404, never 403: nobody may learn whose machine an id is.
        if (!ownerSubject || ownerSubject !== subject) fail(404, 'bot.device_not_found', 'no such machine of yours');
        // The agent reaches a machine only where its owner turned "Let my agent use this computer" on.
        if (req.principal.kind === 'service' && !device.agent_computer) fail(403, 'bot.agent_not_allowed', 'the owner has not let their agent use this computer');
        const desk = req.body?.desk == null || req.body.desk === '' ? (req.principal.kind === 'service' ? '' : 'main') : String(req.body.desk);
        // The agent shows the desk it works on: the private desk or its own desk-<name>, never the owner's own screen
        // (main). The owner, signed in, may link any of their desks.
        // (A malformed name is create()'s to refuse, as bot.invalid_input.)
        if (req.principal.kind === 'service' && (desk === '' || desk === 'main')) fail(422, 'bot.desk_not_agents', 'an agent links the private desk or its own desk-<name>, never the owner\'s screen');
        const made = await shares.create(device, subject, {
            label: req.body?.label || null,
            control: req.body?.control === true,               // the mouse and keyboard only when asked for
            minutes: req.body?.minutes == null || req.body.minutes === '' ? 60 : req.body.minutes,
            desk,
        });
        await domain.audit.record({
            robotId: device.id, deviceId: device.id, subject, operatorKind: req.principal.kind, role: 'owner',
            kind: 'screen.share', value: { desk: made.share.desk, control: made.share.control, expires_at: made.share.expires_at }, result: 'ack',
        });
        res.status(201).json({
            url: `${config.baseUrl}/screen/${made.token}`, expires_at: made.share.expires_at,
            desk: made.share.desk, control: made.share.control, share_id: made.share.id,
        });
    }));

    // ── The machines hub (plan L34, step M2) ───────────────────────────────────────────────────────
    // The machine's owner, or the network's hub (OpenVibe.Network) acting for them: a service holding
    // bot.machine.manage and naming the person in X-OV-Subject. Bot stays the registry underneath, so the
    // machine is the named person's own or it is not there at all (404, never 403: nobody may probe whose
    // machine an id is). A person acts for themself and for nobody else.
    const hubSubject = (req, { read = false } = {}) => {
        if (req.principal.kind !== 'service') fail(403, 'bot.forbidden', 'only the machine\'s owner or the network\'s hub manages a machine');
        // A reader (bot.machine.read) reads one machine of the person it names; it never changes one.
        if (read && MACHINE_READERS.has(req.principal.sub)) {
            if (!apiAuth.granted(req.principal, CAP.machineRead)) fail(403, 'capability.denied', `${CAP.machineRead} not granted`);
            const rs = req.headers['x-ov-subject'];
            if (!rs) fail(422, 'bot.invalid_input', 'a reader acts for a person (X-OV-Subject)');
            return userSubject(rs, 'subject');
        }
        // The hub is the network's own service, and only that one: the capability alone would let any service
        // that holds it name any person in X-OV-Subject and act as them.
        if (req.principal.sub !== HUB_SERVICE) fail(403, 'bot.forbidden', 'only the network\'s hub manages a machine for a person');
        if (!apiAuth.granted(req.principal, CAP.machine)) fail(403, 'capability.denied', `${CAP.machine} not granted`);
        const s = req.headers['x-ov-subject'];
        if (!s) fail(422, 'bot.invalid_input', 'the hub acts for a person (X-OV-Subject)');
        return userSubject(s, 'subject');
    };
    /** The machine, and whose it is. → { device, subject } */
    const hubMachine = async (req, { read = false } = {}) => {
        if (req.principal.kind === 'anonymous') fail(401, 'bot.sign_in', 'sign in to do that');
        const subject = req.principal.kind === 'user'
            ? self(req, req.headers['x-ov-subject'], req.body?.owner)
            : hubSubject(req, { read });
        const device = await domain.devices.get(String(req.params.id || '').slice(0, 64));
        const owner = device && !device.revoked_at ? await domain.devices.ownerOf(device) : null;
        if (!owner || owner !== subject) fail(404, 'bot.device_not_found', 'no such machine of yours');
        return { device, subject };
    };
    r.get('/machines/:id', wrap(async (req, res) => {
        const { device } = await hubMachine(req, { read: true });
        res.json({ machine: await machineView(device) });
    }));
    // A new name for the machine.
    r.patch('/machines/:id', machineManage, wrap(async (req, res) => {
        const { device } = await hubMachine(req);
        const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
        if (!name) fail(422, 'bot.invalid_input', 'a name is 1 to 80 characters');
        const updated = await domain.machines.rename(device.id, name);
        res.json({ machine: await machineView(updated) });
    }));
    // The machine's roles for the network: the whole set, not a change. A role outside the catalogue is refused.
    r.put('/machines/:id/roles', machineManage, wrap(async (req, res) => {
        const { device } = await hubMachine(req);
        let roles;
        try {
            roles = machineRoles.normalise(req.body?.roles);
        } catch (e) {
            if (e && e.unknown) fail(422, 'bot.unknown_role', `${e.role} is not a machine role`);
            fail(422, 'bot.invalid_input', 'roles must be a list of machine roles');
        }
        const updated = await domain.machines.setRoles(device.id, roles);
        if (hub && hub.machineChanged) await hub.machineChanged(updated);
        res.json({ machine: await machineView(updated) });
    }));
    // A one-time code to pair a machine with the person's account, and the command to run on it. The code is
    // shown once here and never again; a new code replaces an unused one.
    r.post('/machines/pairings', pair, wrap(async (req, res) => {
        if (req.principal.kind === 'anonymous') fail(401, 'bot.sign_in', 'sign in to do that');
        const subject = req.principal.kind === 'user'
            ? self(req, req.headers['x-ov-subject'], req.body?.owner)
            : hubSubject(req);
        const pairing = await domain.machines.mint(subject);
        res.status(201).json({ pairing: { code: pairing.code, expires_at: pairing.expires_at, pairing_id: pairing.pairing_id, installer: pairing.installer } });
    }));
    // The machine is no longer the person's: its credential dies here, and its node principal on Network dies with it.
    r.post('/machines/:id/revoke', machineManage, wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        const revoked = await domain.devices.revoke(device.id);
        let networkError = null;
        if (device.node_principal) await domain.devices.revokeNode(device.node_principal).catch((e) => { networkError = e; });
        // The machine's screen stream goes with it (the page that removed a machine used to do this; the hub is the
        // only removal path now). OpenRestream refuses a live stream, so a refusal is best effort, as it was there.
        await domain.machines.screen.archive(device, subject).catch(() => {});
        await domain.devices.revokeVideo(device.id).catch((e) => { networkError = networkError || e; });
        hub.closeDevice(device.id, 'revoked');
        if (networkError) throw networkError;
        res.json({ machine: await machineView(revoked) });
    }));

    // The desks running on the machine (the removed page's desk list): asked of the machine when the person
    // opens them, never on a schedule, and only for named desks. Watching one is the screen route with its name;
    // stopping one or putting it on the owner's Live channel is here.
    const NAMED_DESK = (value) => {
        const desk = String(value || '');
        return machineScreen.DESK.test(desk) && desk !== 'main' ? desk : null;
    };
    r.get('/machines/:id/desks', wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        res.set('Cache-Control', 'private, no-store');
        if (!hub || !hub.isOnline(device.id)) fail(409, 'bot.device_offline', 'the machine is offline: its desks stopped with it, or show here when it is back');
        const offered = hub.computerOf(device.id);
        if (!(offered && offered.desk)) fail(409, 'bot.computer_off', 'this machine runs no desks: it needs OpenVibe Link with the computer plugin');
        const answer = await hub.machineCommand(device.id, { kind: 'user', sub: subject }, subject, { kind: 'desk', value: { action: 'list' }, ms: 8000 });
        if (!answer || answer.result !== 'ack') {
            fail(409, 'bot.device_refused', `the machine did not list its desks: ${(answer && (answer.reason || answer.result)) || 'no answer'}`.slice(0, 300));
        }
        const data = answer.data && typeof answer.data === 'object' ? answer.data : {};
        const desks = (Array.isArray(data.desks) ? data.desks : [])
            .filter((desk) => desk && NAMED_DESK(desk.desk)).slice(0, 50)
            .map((desk) => ({
                desk: String(desk.desk),
                ...(typeof desk.kind === 'string' ? { kind: desk.kind.slice(0, 20) } : {}),
                ...(Number.isInteger(desk.since) ? { since: desk.since } : {}),
                ...(Number.isInteger(desk.width) ? { width: desk.width } : {}),
                ...(Number.isInteger(desk.height) ? { height: desk.height } : {}),
            }));
        res.json({ machine_id: device.id, desks, max_desks: Number.isInteger(data.max_desks) ? data.max_desks : null });
    }));
    r.post('/machines/:id/desks/:desk/stop', manage, wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        const desk = NAMED_DESK(req.params.desk);
        if (!desk) fail(422, 'bot.invalid_input', 'desk is private or desk-<name>');
        if (!hub || !hub.isOnline(device.id)) fail(409, 'bot.device_offline', 'the machine is offline');
        const answer = await hub.machineCommand(device.id, { kind: 'user', sub: subject }, subject, { kind: 'desk', value: { action: 'stop', desk }, ms: 15000 });
        if (!answer || answer.result !== 'ack') {
            fail(409, 'bot.device_refused', `the machine did not stop it: ${(answer && (answer.reason || answer.result)) || 'no answer'}`.slice(0, 300));
        }
        res.json({ machine_id: device.id, stopped: desk });
    }));
    // A desk on the owner's OpenVibe Live channel for up to 30 minutes (Desks plan D8): everyone can watch this
    // one, so the hub says so before the person presses it, never on a page load.
    r.post('/machines/:id/desks/:desk/live', manage, wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        const desk = NAMED_DESK(req.params.desk);
        if (!desk) fail(422, 'bot.invalid_input', 'desk is private or desk-<name>');
        const out = await machineScreen.start(device, subject, { kind: 'user', sub: subject }, { desk, live: true, seconds: machineScreen.limits.SECONDS.max });
        res.status(201).json({ machine_id: device.id, ...out });
    }));
    // The screen links the owner made (the removed page listed them; an agent still makes them through
    // POST /machines/:id/watch-links). Only what is live and unrevoked comes back, never the token itself.
    r.get('/machines/:id/shares', wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        res.set('Cache-Control', 'private, no-store');
        res.json({ machine_id: device.id, shares: await shares.list(device, subject) });
    }));
    // The jobs that ran on the machine (plan 8.2, the Link hub, 12-09): the owner's own, newest first, and how many of
    // other people's ran there (never who or what).
    r.get('/machines/:id/jobs', wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req, { read: true });
        res.set('Cache-Control', 'private, no-store');
        res.json({ machine_id: device.id, ...await domain.machines.recentJobs(device.id, subject) });
    }));
    r.delete('/machines/:id/shares/:share', manage, wrap(async (req, res) => {
        const { device, subject } = await hubMachine(req);
        const out = await shares.revoke(device, subject, req.params.share);
        res.json({ machine_id: device.id, ...out });
    }));
    // ── Steps (the owner's agent): plain step lines, run now as the owner and answered when they end ──
    // The owner themself, or an agent service (OpenVibe.Actor) acting for the owner of a robot with agent_control on.
    // Every step passes the same gate as a person's command (server/routines.js runSteps).
    async function agentRobot(req) {
        const subject = req.principal.kind === 'service' ? actedFor(req) : me(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (req.principal.kind === 'service') {
            if (!AGENT_SERVICES.has(req.principal.sub)) fail(403, 'bot.forbidden', 'steps are for the owner and their agent');
            if (!robot.agent_control) fail(403, 'bot.agent_not_allowed', 'the owner has not let their agent drive this robot');
        }
        if (subject !== robot.owner_subject) fail(403, req.principal.kind === 'service' ? 'bot.agent_not_allowed' : 'bot.forbidden', 'steps run only for the robot\'s owner');
        const profile = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        if (!profile) fail(409, 'bot.profile_missing', 'the robot\'s profile is gone');
        return { robot, subject, profile: profile.profile };
    }
    r.get('/robots/:id/steps', wrap(async (req, res) => {
        needAutomation();
        requireRead(req);
        const { robot, profile } = await agentRobot(req);
        const st = await hub.robotState(robot.id);
        const sensors = st.telemetry && st.telemetry.sensors && typeof st.telemetry.sensors === 'object' ? st.telemetry.sensors : {};
        res.json({
            robot_id: robot.id, name: robot.name, profile_id: robot.profile_id, online: st.online, battery: st.battery, sensors,
            steps: stepHelp(profile), max_steps: AGENT_MAX_STEPS, max_seconds: AGENT_MAX_S,
            // S7: the commands an agent drove through Bot, as steps ("Drive forward 1 m": passed). A command that
            // named its stream is filterable with ?agent_stream=ags_…; the list never carries a second way to command.
            commands: await agentSteps.recent(domain.db, robot.id, { streamId: req.query.agent_stream || null, limit: req.query.limit }),
        });
    }));
    r.post('/robots/:id/steps', commandControl, wrap(async (req, res) => {
        needAutomation();
        requireControlCap(req);
        const { robot, subject, profile } = await agentRobot(req);
        const { steps } = parseSteps(req.body?.steps, profile);
        const principal = req.principal.kind === 'service' ? { ...req.principal, subject } : req.principal;
        const result = await routines.runSteps(robot, steps, { principal, subject });
        res.json({ robot_id: robot.id, result, steps: steps.length });
    }));

    // ── Audit ─────────────────────────────────────────────────────────────────────────────────────
    r.get('/robots/:id/audit', wrap(async (req, res) => {
        await ownerOrRead(req, req.params.id);
        let before = null;
        if (req.query.before != null && req.query.before !== '') {
            before = Number(req.query.before);
            if (!Number.isInteger(before) || before <= 0) fail(422, 'bot.invalid_input', 'before must be an audit id');
        }
        const rows = await domain.audit.listPage(req.params.id, { before, limit: Number(req.query.limit) || 50 });
        res.json({ audit: rows.map(auditPresent), next_before: rows.length ? rows[rows.length - 1].id : null });
    }));

    // ── Jobs (Run → Bot: hand a platform.job@1 to a paired Link, server/jobs/index.js) ────────────
    // Internal and service-to-service only: OpenVibe.Run's Network service token, never a person's.
    r.post('/jobs', jobs, wrap(async (req, res) => {
        requireJobDispatch(req);
        const project = req.body?.project_id;
        if (project == null || project === '') fail(422, 'bot.invalid_input', 'project_id is required (Run is the payer)');
        // AI at work (item 172): public work is OpenVibe.Run's word alone, as a boolean. Another service claiming it is
        // refused, never recorded; without it the job is unknown work and never counted (server/events/ai-activity.js).
        const publicWork = req.body?.public_work;
        if (publicWork != null && typeof publicWork !== 'boolean') fail(422, 'bot.invalid_input', 'public_work is true or false');
        if (publicWork === true && req.principal.sub !== 'svc:run') fail(403, 'bot.forbidden', 'only OpenVibe.Run attests public work');
        res.status(201).json(await jobService.dispatch(req.body?.node_id, req.body?.job, {
            project, subject: req.body?.subject ?? null, provider: req.body?.provider ?? null, publicWork: publicWork === true,
        }));
    }));
    r.post('/jobs/:id/cancel', jobs, wrap(async (req, res) => {
        requireJobDispatch(req);
        res.json(await jobService.cancel(req.params.id));
    }));
    // What the job's person typed (contracts 0.442.0 job_stdin): an agent's own sign-in reads the code its page shows.
    r.post('/jobs/:id/stdin', jobs, wrap(async (req, res) => {
        requireJobDispatch(req);
        const b = req.body || {};
        res.json(await jobService.stdin(req.params.id, { data: typeof b.data === 'string' ? b.data : '', eof: b.eof === true, subject: b.subject ?? null }));
    }));
    r.get('/jobs/:id', wrap(async (req, res) => {
        requireJobDispatch(req);
        const state = await jobService.state(req.params.id);
        if (!state) fail(404, 'bot.job_not_found', 'no such job');
        res.json(state);
    }));

    // ── Pairing without a prior socket (the agent may POST instead of using the WS) ───────────────
    r.post('/pair', pair, wrap(async (req, res) => {
        const result = await domain.pairing.redeem({
            robot: req.body?.robot || null, code: req.body?.code, agent_version: req.body?.agent_version || null,
            device_kind: req.body?.device_kind || 'onboard', drivers: Array.isArray(req.body?.drivers) ? req.body.drivers : [],
            capabilities: req.body?.capabilities && typeof req.body.capabilities === 'object' ? req.body.capabilities : {}, name: req.body?.name || null,
        });
        res.status(201).json({ device_id: result.device.id, credential: result.credential, ...domain.present.video(result), robot_id: json(result.device.robot_ids, [])[0], profile: result.profile });
    }));

    // ── A device asking to be added (server/claims.js): the installer run with no robot and no code ─
    // Anyone may start one: it only makes a code for a signed-in person to approve on /link. Only the secret the start
    // answered reads it back (a header of its own, so it is never taken for a token). Both are counted by address.
    const claimStart = limits('bot.claim', { minute: 6, hour: 40 });
    const claimPoll = limits('bot.claim.poll', { minute: 40, hour: 1200 });
    const needClaims = () => { if (!claims) fail(503, 'bot.unavailable', 'adding a device by code is not available here'); };
    r.post('/claims', claimStart, wrap(async (req, res) => {
        needClaims();
        // setup_key: a card made on /setup/sd-card (server/setup-keys.js) approves its own claim.
        const out = await claims.start({ hostname: req.body?.hostname, hardware: req.body?.hardware, address: req.ip || null,
            setupKey: typeof req.body?.setup_key === 'string' ? req.body.setup_key : null });
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(out);
    }));
    r.get('/claims/:id', claimPoll, wrap(async (req, res) => {
        needClaims();
        res.setHeader('Cache-Control', 'no-store');
        res.json(await claims.poll(req.params.id, String(req.headers['x-ov-claim-secret'] || '')));
    }));

    // ── Bootstrap of a Network-paired machine (its Link token, once after pairing) ────────────────
    // Binds the machine to its robot and issues its WHIP publish key; calling again re-issues the key (the
    // old one stops working) for the same device. POST /pair's answer without a credential.
    r.post('/devices/bind', pair, wrap(async (req, res) => {
        if (req.principal.kind !== 'link') fail(401, 'bot.link_token_required', 'a Network Link token (audience openvibe.bot) is required');
        const device = await domain.devices.bindNode(req.principal.principal);
        const issued = await domain.devices.issuePublishKey(device.id);
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json({ device_id: issued.device.id, ...domain.present.video(issued), robot_id: json(issued.device.robot_ids, [])[0], profile: issued.profile });
    }));

    return r;
}

/** The HTTP status a refused command's gate code answers with (the /control refusal codes, docs/protocol.md §2). */
function commandRefusalStatus(code) {
    if (code === 'bot.robot_not_found') return 404;
    if (code === 'bot.not_an_operator' || code === 'bot.read_only' || code === 'bot.forbidden' || code === 'bot.not_your_turn') return 403;
    if (code === 'bot.cooldown' || code === 'bot.turn_budget') return 429;
    if (code === 'bot.device_offline' || code === 'bot.command_pending' || code === 'bot.computer_off' || code === 'bot.person_driving' || code === 'bot.no_speaker') return 409;
    return 422;   // unknown_command, command_not_allowed, unknown_actuator, invalid_input, text_too_long
}

function auditPresent(a) {
    return { id: a.id, robot_id: a.robot_id, device_id: a.device_id, operator_subject: a.operator_subject, operator_kind: a.operator_kind, role: a.role, kind: a.kind, value: a.value, result: a.result, reason: a.reason, latency_ms: a.latency_ms, at: a.at };
}

module.exports = { v1Router, CAP, AGENT_SERVICES, MACHINE_SERVICES };
