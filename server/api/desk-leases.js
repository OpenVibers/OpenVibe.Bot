'use strict';
const { parseOrigins } = require('../browser-origins');
/**
 * Desk leases for OpenVibe.Run's sessions (contracts 0.223.0, capability bot.desk.session; the Desks plan's D6). Run,
 * with a service token naming the session's person in X-OV-Subject, leases one named browser desk on a machine:
 *
 *   GET    /api/v1/desk-hosts                              where a desk may go for this person: their own machines
 *                                                          (where they let agents use them) and desk hosts that serve
 *                                                          other people, each with its trust class and its room
 *   POST   /api/v1/machines/:id/desk-leases                bot.desk-lease-create-request@1 → 201 bot.desk-lease@1: the
 *                                                          desk is started (kind browser, the lease's size)
 *   GET    /api/v1/machines/:id/desk-leases/:desk          the lease, to its person only
 *   POST   /api/v1/machines/:id/desk-leases/:desk/commands screen, input or browser on that desk alone (bot.command@1
 *                                                          without desk) → bot.command-result@1's fields
 *   DELETE /api/v1/machines/:id/desk-leases/:desk          the desk is stopped and the lease ends
 *
 * A machine takes a lease when it is the person's own and its owner turned on "Let my agent use this computer", or when
 * its owner offers its desks to other people (shared_desks) and its Link runs every desk in its own sandbox (describe
 * desk.isolation "sandbox", Link v0.32.0), and it lets everybody's jobs use its internet connection. Anything else is
 * 404, never confirmed to exist. A leased desk is the session's alone: the machine's own routes refuse it (api/v1.js),
 * and on a shared host nothing but browser desks runs.
 *
 * With BOT_DESKS_THROUGH_EXIT on, a lending machine whose owner keeps its connection for their own jobs is listed
 * exit_only: Bot asks Network for the session's desk plan at the lease, at its repeat and at every use, and the desk is the
 * person's only while that plan goes out through an OpenVibe exit (../machine-network.js throughExit); otherwise 403
 * bot.network_owner_only with the machine's sentence. A whole desktop there only where the Link confines it to that plan.
 *
 * Such a machine, when it is official (ov-th-van-1: one core, beside Codes jobs), lends desks beside its other work: its
 * room is its own max_desks less the desks running and a whole desk for each job Bot holds there. People wait for it in a
 * fair queue, one place each (desk_queue), shown as queue { place, waiting } in /desk-hosts and in the busy answer; a
 * place is kept while Run asks again within two minutes, and each person ahead holds one browser desk's room. With
 * BOT_EXIT_DESK_SESSION_MS (0, off) a lease there lasts that long: then its desk is stopped and the lease ends as DELETE
 * ends it (the answer says when, OV-Desk-Ends-At), and its next use is 404 bot.lease_time_up.
 */
const express = require('express');
const { validate, http } = require('openvibe-contracts');
const { fail, userSubject } = require('../util');
const machineNetwork = require('../machine-network');

const CAPABILITY = 'bot.desk.session';
const RUN = 'svc:run';
const MACHINE_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const DESK_RE = /^desk-[a-z0-9][a-z0-9-]{0,23}$/;
const ACTS = new Set(['screen', 'input', 'browser']);
const KINDS = new Set(['browser', 'desktop']);   // contracts 0.433.0: a lease is a browser desk or a whole desktop
const COST = { browser: 1, desktop: 2 };          // in half desks, as the plugin counts them
const MAX_DESKS_CAP = 10;   // the computer plugin's own cap on max_desks; a browser desk counts as half
const QUEUE_HOLD_MS = 120000;   // a place in the queue is kept while Run asks again within this (its session's renewal)
const JOB_COST = 2;             // on an official exit-only machine, a job takes a whole desk's room
const TIME_UP = 'This desk\'s time is up.';

/** The refusal codes a command can come back with, as HTTP statuses (as api/v1.js commandRefusalStatus). */
function refusalStatus(code) {
    if (code === 'bot.forbidden' || code === 'bot.not_an_operator') return 403;
    if (code === 'bot.device_offline' || code === 'bot.command_pending' || code === 'bot.computer_off' || code === 'bot.person_driving') return 409;
    return 422;
}

function router({ domain, apiAuth, hub, config = {}, limit = (req, res, next) => next(), deskPlans: givenPlans, now = Date.now }) {
    const r = express.Router();
    const sessionMs = (config.deskHosts && config.deskHosts.exitSessionMs) || 0;
    // Desks through an OpenVibe exit (off by default): Network's plan for each such desk, asked for every use.
    const throughExit = !!(config.deskHosts && config.deskHosts.throughExit);
    const deskPlans = givenPlans !== undefined ? givenPlans
        : (throughExit && config.oauth && config.oauth.clientSecret ? require('../network').createDeskPlans(config) : null);
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    // A shared desk host is first-party where the owner rank marked it official (12-13), community otherwise.
    void config;

    /** Only Run, with bot.desk.session, acting for a person (X-OV-Subject). → that person's subject */
    function runFor(req) {
        if (req.principal.kind === 'anonymous') fail(401, 'bot.sign_in', 'sign in to do that');
        if (req.principal.kind !== 'service' || req.principal.sub !== RUN) fail(403, 'bot.forbidden', 'desk leases are OpenVibe.Run\'s, for its sessions');
        if (!apiAuth.granted(req.principal, CAPABILITY)) fail(403, 'capability.denied', `${CAPABILITY} not granted`);
        const s = req.headers['x-ov-subject'];
        if (!s) fail(422, 'bot.invalid_input', 'a session acts for a person (X-OV-Subject)');
        return userSubject(s, 'subject');
    }

    const sensors = (deviceId) => {
        const st = hub.deviceState(deviceId) || {};
        return st.telemetry && st.telemetry.sensors && typeof st.telemetry.sensors === 'object' ? st.telemetry.sensors : {};
    };
    const deskKinds = (offered) => (offered && offered.desk && offered.desk.named === true && Array.isArray(offered.desk.kinds) ? offered.desk.kinds : []);
    const sandboxed = (offered) => !!(offered && offered.desk && offered.desk.isolation === 'sandbox');

    /**
     * The kinds of desk a person may lease on a machine: on their own machine where agents may use it, every kind it
     * runs; on another's, a browser where its owner lends desks (shared_desks) and a whole desktop where its owner lends
     * desktops (shared_desktops, Link v0.65.0), each only when its Link sandboxes every desk. → { device, shared, trust,
     * offered, kinds } or null.
     */
    async function usable(device, subject) {
        if (!device || device.revoked_at) return null;
        const offered = hub.computerOf(device.id);
        const kinds = deskKinds(offered).filter((k) => KINDS.has(k));
        if (!kinds.length) return null;
        const owner = await domain.devices.ownerOf(device);
        // sandboxed (12-13): the owner's own machine may be a desk host for other people too; its Link then runs every desk
        // in a sandbox whose browsing needs Network's egress plan, so Run must prepare one for the owner's sessions as well
        // (the owner's computers on ov-node-01 never drew a frame: Network answered 404 for the desk's plan).
        if (owner === subject && device.agent_computer) return { device, shared: false, trust: 'user-owned', offered, kinds, sandboxed: sandboxed(offered) };
        if (!sandboxed(offered)) return null;
        // A desk browses through the machine's internet connection: another person's only where its owner chose
        // "for everybody's jobs" (../machine-network.js). Turned back to "only yours", a live lease is gone on its next use.
        // With BOT_DESKS_THROUGH_EXIT, such a machine still lends, exit-only: each lease then needs Network's plan (exitPlan).
        const exitOnly = !machineNetwork.othersMayUse(device);
        if (exitOnly && !throughExit) return null;
        const lent = kinds.filter((k) => (k === 'desktop' ? device.shared_desktops : device.shared_desks))
            .filter((k) => !exitOnly || machineNetwork.viaExitKinds(offered.desk).includes(k));
        if (!lent.length) return null;
        return { device, shared: true, trust: device.official ? 'first-party' : 'community', offered, kinds: lent, ...(exitOnly ? { exitOnly: true } : {}) };
    }
    /** An exit-only machine's desk is the session's while Network's plan for it goes out through an OpenVibe exit. */
    async function exitPlan(u, session, desk) {
        if (!u.exitOnly) return;
        const plan = deskPlans ? await deskPlans.plan({ session, machine: u.device.id, desk }) : null;
        if (!machineNetwork.throughExit(plan, { session, machine: u.device.id, desk })) fail(403, 'bot.network_owner_only', machineNetwork.REFUSED);
    }
    /** An official machine that lends only through an exit: desks beside its jobs, a fair queue and the time limit. */
    const queued = (u) => !!(u.exitOnly && u.device.official);
    const endsAt = (u, lease) => (queued(u) && sessionMs ? Date.parse(lease.created_at) + sessionMs : null);
    const overdue = (u, lease) => { const at = endsAt(u, lease); return at !== null && at <= now(); };
    /** Stop the lease's desk and end the lease, as DELETE does. → whether the machine said it stopped */
    async function end(req, device, lease) {
        const subject = lease.owner.replace(/^user:/, '');
        let stopped = false;
        try {
            const result = await hub.machineCommand(device.id, principalFor(req, subject), subject, { kind: 'desk', value: { action: 'stop', desk: lease.desk }, ms: 20000 });
            stopped = !!(result && result.result === 'ack');
        } catch { /* an offline machine stops its desks when it comes back without the lease (the plugin's idle stop) */ }
        await domain.deskLeases.remove(device.id, lease.desk);
        return stopped;
    }
    /** The leases past their time on the machine end, so the next person in line gets the room. */
    async function endOverdue(req, u) {
        if (!queued(u) || !sessionMs) return;
        for (const lease of await domain.deskLeases.list(u.device.id)) if (overdue(u, lease)) await end(req, u.device, lease);
    }
    /** The room on a machine in half desks (the plugin's own count: a browser desk 1, a whole desktop 2, max_desks × 2). */
    async function room(u) {
        const { device, offered } = u;
        const max = Math.min(MAX_DESKS_CAP, Number(offered.desk.max_desks) || 1) * 2;
        const running = Number.isInteger(sensors(device.id).computer_desks) ? sensors(device.id).computer_desks : 0;
        const leased = await domain.deskLeases.cost(device.id);
        const jobs = queued(u) ? JOB_COST * await domain.deskLeases.jobsOn(device.id) : 0;
        const used = Math.max(running, leased) + jobs;
        return { max, used, free: Math.max(0, max - used), running, jobs };
    }
    /** The person's place in the machine's queue: { waiting, place (null when not in it), ahead }. */
    async function line(u, owner) {
        const q = await domain.deskLeases.queue(u.device.id, QUEUE_HOLD_MS);
        const i = q.indexOf(owner);
        return { waiting: q.length, place: i < 0 ? null : i + 1, ahead: i < 0 ? q.length : i };
    }
    const endsHeader = (res, u, lease) => { const at = endsAt(u, lease); if (at !== null) res.set('OV-Desk-Ends-At', new Date(at).toISOString()); };

    // A rented machine's join code (plan S12, 12-13): Run asks for each rental it provisions, acting for its compute owner,
    // and hands the code to the provider as the machine's environment. Only for BOT_RENTAL_OWNER; one live code per rental.
    r.post('/rentals/pairings', limit, express.json({ limit: '2kb' }), wrap(async (req, res) => {
        const subject = runFor(req);
        const pairing = await domain.machines.mintRental(subject, req.body && req.body.rental_id);
        res.set('Cache-Control', 'no-store').status(201).json({ pairing });
    }));

    r.get('/desk-hosts', limit, wrap(async (req, res) => {
        const subject = runFor(req);
        // ?kind=desktop lists the hosts that lend whole desktops; without it, the browser hosts (as before 0.433.0).
        const want = req.query.kind === undefined ? 'browser' : String(req.query.kind);
        if (!KINDS.has(want)) fail(422, 'bot.invalid_input', 'kind is browser or desktop');
        const own = await domain.machines.list(subject);
        const shared = await domain.machines.listSharedDesks();
        const seen = new Set();
        const hosts = [];
        for (const d of [...own, ...shared]) {
            if (seen.has(d.id)) continue;
            seen.add(d.id);
            const u = await usable(d, subject);
            if (!u || !u.kinds.includes(want)) continue;
            const online = !!(hub.isOnline && hub.isOnline(d.id));
            await endOverdue(req, u);
            const rm = await room(u);
            // On a queued machine, each person ahead holds one browser desk's room.
            const ln = queued(u) ? await line(u, `user:${subject}`) : null;
            if (ln) rm.free = Math.max(0, rm.free - ln.ahead);
            // free counts desks of the kind asked: a desktop takes two halves.
            // What the machine is, in the few facts placement weighs (Link v0.66): memory, threads, GPU, virtualization.
            const specs = require('../machine-specs').summary(typeof d.specs === 'string' ? JSON.parse(d.specs) : d.specs);
            hosts.push({ machine_id: d.id, trust: u.trust, shared: u.shared, online, region: null, kinds: u.kinds, max_browser_desks: rm.max, used: rm.used, ...(specs ? { specs } : {}),
                free: online ? Math.floor(rm.free / COST[want]) : 0,
                ...(u.shared ? { limits: u.offered.desk.limits || null } : { name: d.name || null }), ...(u.sandboxed ? { sandboxed: true } : {}),
                ...(u.exitOnly ? { exit_only: true } : {}),
                ...(ln ? { queue: { place: ln.place, waiting: ln.waiting }, ...(sessionMs ? { session_ms: sessionMs } : {}) } : {}) });
        }
        res.set('Cache-Control', 'no-store').json({ hosts });
    }));

    /** The machine as the person may use it; with kind, one that runs that kind (a machine they may use for another kind is 409). */
    async function machineFor(req, subject, kind = null) {
        const id = String(req.params.id || '');
        if (!MACHINE_RE.test(id)) fail(404, 'bot.device_not_found', 'no such machine for you');
        const u = await usable(await domain.devices.get(id), subject);
        if (!u) fail(404, 'bot.device_not_found', 'no such machine for you');
        if (kind && !u.kinds.includes(kind)) fail(409, 'bot.kind_unavailable', `this machine does not lend ${kind === 'desktop' ? 'whole desktops' : 'browser desks'} to you`);
        return u;
    }
    /** The person's lease, to stop it: only that it is theirs counts, not what the machine lends now or whether it is online. */
    async function leaseToStop(req, subject) {
        const id = String(req.params.id || ''), desk = String(req.params.desk || '');
        const lease = MACHINE_RE.test(id) && DESK_RE.test(desk) ? await domain.deskLeases.get(id, desk) : null;
        if (!lease || lease.owner !== `user:${subject}`) fail(404, 'bot.lease_not_found', 'no such desk lease for you');
        return { id, lease };
    }
    /** The person's lease on the machine; an exit-only machine's lease is checked with Network again, and one past its time ends. */
    async function leaseFor(req, subject) {
        const u = await machineFor(req, subject);
        const desk = String(req.params.desk || '');
        const lease = DESK_RE.test(desk) ? await domain.deskLeases.get(u.device.id, desk) : null;
        if (!lease || lease.owner !== `user:${subject}`) fail(404, 'bot.lease_not_found', 'no such desk lease for you');
        if (!u.kinds.includes(lease.kind)) fail(404, 'bot.lease_not_found', 'no such desk lease for you');   // its owner stopped lending that kind
        if (overdue(u, lease)) {
            await end(req, u.device, lease);
            fail(404, 'bot.lease_time_up', TIME_UP);
        }
        await exitPlan(u, lease.session, lease.desk);
        return { ...u, lease };
    }
    const principalFor = (req, subject) => ({ ...req.principal, subject });

    r.post('/machines/:id/desk-leases', limit, express.json({ limit: '8kb' }), wrap(async (req, res) => {
        const subject = runFor(req);
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        let origins;
        try { origins = parseOrigins(body.origins); } catch (e) { fail(422, 'bot.invalid_input', e.message); }
        const { origins: _boundary, ...leaseBody } = body;
        const check = validate('bot.desk-lease-create-request@1', leaseBody);
        if (!check.valid) fail(422, 'bot.invalid_input', `invalid lease: ${(check.errors && check.errors[0] && check.errors[0].message) || 'bad value'}`.slice(0, 300));
        const kind = KINDS.has(body.kind) ? body.kind : 'browser';
        const u = await machineFor(req, subject, kind);
        // Asked here every time, the repeat of a lease too: a plan bound to this session, machine and desk.
        await exitPlan(u, body.session, body.desk);
        const owner = `user:${subject}`;
        const mine = await domain.deskLeases.forSession(body.session);
        if (mine) {
            const oldOrigins = await domain.deskLeases.origins(mine.machine_id, mine.desk);
            if (mine.machine_id === u.device.id && mine.desk === body.desk && mine.owner === owner && mine.kind === kind && JSON.stringify(oldOrigins) === JSON.stringify(origins)) {
                if (overdue(u, mine)) { await end(req, u.device, mine); fail(404, 'bot.lease_time_up', TIME_UP); }
                endsHeader(res, u, mine);
                return res.status(200).json(mine);
            }
            fail(409, 'bot.lease_conflict', 'that session holds another desk');
        }
        if (u.shared && origins !== null) fail(409, 'bot.origin_boundary_unavailable', 'this shared desk cannot enforce a task origin list');
        if (kind === 'desktop' && origins !== null) fail(409, 'bot.origin_boundary_unavailable', 'a whole desktop cannot enforce a task origin list');
        if (!(hub.isOnline && hub.isOnline(u.device.id))) fail(409, 'bot.device_offline', 'the machine is offline');
        // On a queued machine the room is counted where the lease is written, under the lock every job written to the
        // machine takes: its leases and its jobs, then one browser desk for each person ahead in line. No room there is a
        // place in line, or the one the person holds.
        let fit = null;
        if (queued(u)) {
            await endOverdue(req, u);
            const rm = await room(u);
            fit = { max: rm.max, running: rm.running, jobCost: JOB_COST, ahead: (await line(u, owner)).ahead };
        } else if ((await room(u)).free < COST[kind]) fail(409, 'bot.machine_busy', 'the machine has no room for another desk right now');
        const width = Number.isInteger(body.width) ? body.width : 1280;
        const height = Number.isInteger(body.height) ? body.height : 800;
        const lease = await domain.deskLeases.create({ deviceId: u.device.id, desk: body.desk, session: body.session, owner, width, height, shared: u.shared, origins, kind, room: fit });
        if (lease && lease.noRoom) {
            await domain.deskLeases.wait(u.device.id, owner, body.session, QUEUE_HOLD_MS);
            const ln = await line(u, owner);
            return http.sendProblem(res, 409, 'bot.machine_busy', { detail: `the machine is busy: you are number ${ln.place} in line`, ctx: req.ov,
                extra: { queue: { place: ln.place, waiting: ln.waiting } } });
        }
        if (!lease) fail(409, 'bot.desk_busy', 'that desk is in use');
        // The desk starts now; a machine that refuses it gives the lease back at once.
        let result;
        try {
            result = await hub.machineCommand(u.device.id, principalFor(req, subject), subject, {
                id: `lease-${body.session}`.slice(0, 64), kind: 'desk', ms: 30000,
                value: { action: 'start', desk: body.desk, kind, width, height },
            });
        } catch (e) { result = { result: 'refused', code: 'bot.device_offline', reason: e.message }; }
        if (!result || result.result !== 'ack') {
            await domain.deskLeases.remove(u.device.id, body.desk);
            const code = result && result.code ? result.code : result && result.result === 'nack' ? 'bot.desk_failed' : 'bot.device_offline';
            fail(code === 'bot.desk_failed' ? 502 : refusalStatus(code), code, (result && result.reason) || 'the machine did not start the desk');
        }
        // Out of line once the desk runs: a machine that refused it leaves the person their place.
        if (queued(u)) await domain.deskLeases.leaveQueue(u.device.id, owner);
        endsHeader(res, u, lease);
        res.status(201).json(lease);
    }));

    r.get('/machines/:id/desk-leases/:desk', limit, wrap(async (req, res) => {
        const subject = runFor(req);
        const u = await leaseFor(req, subject);
        endsHeader(res, u, u.lease);
        res.set('Cache-Control', 'no-store').json(u.lease);
    }));

    r.post('/machines/:id/desk-leases/:desk/commands', limit, express.json({ limit: '64kb' }), wrap(async (req, res) => {
        const subject = runFor(req);
        const { device, lease } = await leaseFor(req, subject);
        const kind = String((req.body && req.body.kind) || '');
        const value = req.body && req.body.value && typeof req.body.value === 'object' && !Array.isArray(req.body.value) ? req.body.value : null;
        if (!ACTS.has(kind) || !value) fail(422, 'bot.invalid_input', 'kind is screen, input or browser, with a value');
        if (lease.kind === 'desktop' && kind === 'browser') fail(422, 'bot.kind_mismatch', 'a whole desktop is used with screen and input: its browser is a window on it');
        if ('desk' in value) fail(422, 'bot.invalid_input', 'a session acts on its own desk only: leave out desk');
        if ('origins' in value) fail(422, 'bot.invalid_input', 'a session uses the origin list fixed when its desk was leased');
        const origins = kind === 'browser' ? await domain.deskLeases.origins(device.id, lease.desk) : null;
        const result = await hub.machineCommand(device.id, principalFor(req, subject), subject, {
            id: req.body.id, kind, value: { ...value, desk: lease.desk, ...(origins !== null ? { origins } : {}) }, ms: req.body.ms,
        });
        res.json({ machine_id: device.id, desk: lease.desk, ...result });
    }));

    r.delete('/machines/:id/desk-leases/:desk', limit, wrap(async (req, res) => {
        const subject = runFor(req);
        // Stopping a desk is always allowed: it ends what runs there, whatever Network says or the machine lends by now.
        const { id, lease } = await leaseToStop(req, subject);
        const stopped = await end(req, { id }, lease);
        res.json({ machine_id: id, desk: lease.desk, ended: true, stopped });
    }));

    return r;
}

module.exports = { router, CAPABILITY, refusalStatus };
