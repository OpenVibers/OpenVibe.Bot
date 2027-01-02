'use strict';

/**
 * The dispatcher (plan T14 step L1): Bot hands platform.job@1 jobs to a paired Link over the device link and
 * meters them (platform.job-frame@1, docs/protocol.md "Jobs"). The Run service, which owns run.job.*, calls it
 * over the internal HTTP API (bot.job.dispatch): POST /api/v1/jobs, POST /api/v1/jobs/:id/cancel and
 * GET /api/v1/jobs/:id (server/api/v1.js), through the jobs service server/jobs/index.js, which also holds the one
 * createJobFrames instance the device socket (server/realtime.js) uses.
 *
 *   dispatch(db, nodeId, job, { link, project, subject, provider })   validate, store, send (`job`)
 *   cancel(db, jobId, { link })                                        `job_cancel`
 *   createJobFrames({ db, usage, log, now })                           the device side: ack/nack of a job,
 *                                                                      job_started, job_stdout, job_usage,
 *                                                                      job_exit (→ job_exit_ack), and the resend
 *                                                                      on reconnect
 *
 * `link` is the realtime hub (sendToDevice). A job is sent only to a device whose stored
 * capabilities.worker.runtime_classes lists its class. An unacked job is resent on every reconnect (the Link acks
 * a job it already holds again, or answers with its job_exit, and never runs one twice). job_exit_ack goes out
 * once every reading of the job is committed to run_usage_outbox, from which the relay delivers it to Billing.
 */
const crypto = require('crypto');
const { validate } = require('openvibe-contracts');
const { identity } = require('./args-end');
const inputRefs = require('./input-refs');
const store = require('./store');
const metering = require('./metering');
const { fail, json } = require('../util');

const JOB = 'platform.job@1';

/**
 * A value with every NUL character replaced (U+FFFD), at any depth. PostgreSQL text and jsonb cannot hold U+0000:
 * one in a job's result made job_exit fail with 22P05, the job was never settled, and its Codes task showed
 * "Starting…" until the job's 45-minute limit (12-11, job_01M9HWZKXR122SW13CKD16N0ST: a DeepSeek run's output).
 */
function noNul(value) {
    if (typeof value === 'string') return value.includes('\u0000') ? value.replace(/\u0000/g, '\ufffd') : value;
    if (Array.isArray(value)) return value.map(noNul);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[noNul(k)] = noNul(v);
        return out;
    }
    return value;
}
const FRAME = 'platform.job-frame@1';
const READING = 'platform.usage-sample@1';
const STDOUT_RING_BYTES = 1024 * 1024;   // the last 1 MiB of each job's stdout
const STDOUT_JOBS = 1024;                // rings kept, oldest dropped first

const brief = (errors) => (errors || []).slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ');
/** The classes a device's stored capabilities advertise (OpenVibe Link status.capabilities.worker). */
function advertisedClasses(capabilities) {
    const worker = json(capabilities, {}).worker;
    return worker && Array.isArray(worker.runtime_classes) ? worker.runtime_classes.filter((c) => typeof c === 'string') : [];
}
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
/**
 * Is the stored row this request? Its args by identity: an ended job, or one whose input is named by a ref
 * (./input-refs), may keep only a text's hash, and the request's text under that name is compared by its hash too.
 */
function sameRequest(row, job) {
    const ended = inputRefs.endedOf(row);
    return canonical({ ...row.job, args: identity(row.job.args, ended, row.job) }) === canonical({ ...job, args: identity(job.args, inputRefs.endedLike(job.args, ended), job) });
}
const liveDevice = (db, id) => db.maybe('SELECT id, capabilities, robot_ids, owner_subject, agent_version, shared_jobs, network_for, official_by FROM devices WHERE id = $1 AND revoked_at IS NULL', [id]);
// Whose jobs may use the machine's internet connection, its owner's choice (../machine-network.js).
const machineNetwork = require('../machine-network');
/** Whether a machine runs other people's jobs now: its owner's shared_jobs and its Link's worker.serve_others (v0.65.0). */
const servesOthers = (device) => !!(device && device.shared_jobs && (json(device.capabilities, {}).worker || {}).serve_others === true);
/** The person a job is for (`user:usr_…` → usr_…), or null for a service's or nobody's. */
const personOf = (subject) => (typeof subject === 'string' && /^user:usr_/.test(subject) ? subject.slice('user:'.length) : null);

// A person's own sandbox on a machine (contracts 0.442.0 platform.job@1 `sandbox`, Link v0.72.0; the owner, 11-16: "that
// shit should install when the user goes to use openvibe.computer or openvibe.link … their sandbox"). Another person's
// job names it, so the machine keeps that person's installed agents and sign-ins for their next job, without learning
// who they are: a keyed hash of the machine and the person, the same every time, different on every machine. The key
// is BOT_SANDBOX_KEY, else one derived from the service's own secret for this purpose only; with neither, no id is sent
// and the job keeps nothing (as before). The machine owner's own job names none (its sandbox is the owner's).
let sandboxKey = null;
function sandboxKeyOf(env = process.env) {
    if (sandboxKey !== null) return sandboxKey;
    const own = String(env.BOT_SANDBOX_KEY || '').trim();
    const base = String(env.OV_OAUTH_CLIENT_SECRET || '').trim();
    sandboxKey = own ? Buffer.from(own) : base ? Buffer.from(crypto.hkdfSync('sha256', base, 'openvibe.bot', 'sandbox id v1', 32)) : Buffer.alloc(0);
    return sandboxKey;
}
function sandboxOf(nodeId, person, env) {
    const key = sandboxKeyOf(env);
    if (!key.length || !person || !nodeId) return null;
    return `sbx_${crypto.createHmac('sha256', key).update(`${nodeId}\n${person}`).digest('hex').slice(0, 32)}`;
}
/** The job frame for a device: another person's job marked and, when a key exists, naming their sandbox. */
function jobFrame(job, nodeId, person, other) {
    if (!other) return { type: 'job', job };
    const sandbox = sandboxOf(nodeId, person);
    return { type: 'job', job: sandbox ? { ...job, sandbox } : job, for: 'other' };
}
// A skill job runs code the person (or a model) wrote, inside the job's own directory: the skill can read every
// file there. OpenVibe.Link v0.56.0 is the first Link whose job sandbox keeps the owner's sign-in files out of
// that directory, so an older Link cannot run a skill job: its plan logins would sit where the skill can read
// them. Link has no auto-update, so the refusal has to happen here, where the machine's Link version is known.
const SKILL_RUNNER_ARTIFACT = 'openvibe-skill-runner';
const MIN_SKILL_LINK = '0.56.0';
const UPDATE_LINK = 'Update Link to run skills';
/** "0.56.0" or "v0.56.0" -> [0, 56, 0]; anything else (a dev build, a phone) -> null. */
function versionOf(value) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value == null ? '' : value).trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
/** Does this Link carry the guarantee? A version that cannot be read proves nothing, so it does not. */
function linkCarriesGuarantee(value, min = MIN_SKILL_LINK) {
    const a = versionOf(value);
    const b = versionOf(min);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i]; }
    return true;
}
/** Whose machine it is: a worker machine's owner, else its robot's owner (every device here is a person's own). */
async function ownerOfDevice(db, device) {
    if (device.owner_subject) return device.owner_subject;
    const robotId = json(device.robot_ids, [])[0];
    const robot = robotId ? await db.maybe('SELECT owner_subject FROM robots WHERE id = $1', [robotId]) : null;
    return robot ? robot.owner_subject : null;
}

/**
 * Validate `job` against platform.job@1, store it for device `nodeId` and send it if the device is connected
 * (else it goes out when the device connects). The same job again is idempotent; another body under the same
 * id is refused. → { job: row, sent }
 */
async function dispatch(db, nodeId, job, { link, project = null, subject = null, provider = null, publicWork = false, now = () => Date.now() } = {}) {
    const v = validate(JOB, job);
    if (!v.valid) fail(422, 'bot.invalid_job', `the job is not a valid ${JOB}: ${brief(v.errors)}`);
    // The attribution every reading of the job will carry, checked now so a reading is never refused later.
    const probe = validate(READING, metering.secondReading({ jobId: job.id, n: 0, startedMs: 0, nodeId: String(nodeId), project, subject, provider }));
    if (!probe.valid) fail(422, 'bot.invalid_job', `project, subject or provider cannot attribute a reading: ${brief(probe.errors)}`);
    // An input named by a ref (`args.audio` beside the old `args.audio_b64`): checked now. run_jobs keeps the ref only; the
    // inline copy waits in run_job_inputs until the Link answers or the job's ttl runs out, so a resend on a reconnect
    // still carries it.
    inputRefs.check(job);
    const kept = inputRefs.rowForm(job);
    const device = await liveDevice(db, nodeId);
    if (!device) fail(404, 'bot.device_not_found', 'no such device, or it is revoked');
    if (!advertisedClasses(device.capabilities).includes(job.class)) fail(409, 'bot.class_unadvertised', `the device does not advertise the runtime class ${job.class}`);
    // A person's machine runs that person's own jobs (contracts 0.161.0, ADR-046), and another person's only where its
    // owner turned "Run other people's jobs" on (shared_jobs) and its Link serves other people (worker.serve_others,
    // v0.65.0; 2026-11-14). Run names the job's requester as `subject` (`user:usr_…`); a service's or nobody's job
    // never runs on a person's machine, whatever the placer chose.
    const owner = await ownerOfDevice(db, device);
    const person = personOf(subject);
    if (!owner || !person || (person !== owner && !servesOthers(device))) fail(403, 'bot.not_owner', "a person's machine runs only that person's own jobs, unless its owner lends it");
    // Another person's job that asks for a network goes out through the machine's connection only where its owner chose
    // "for everybody's jobs" (network_for): checked here at every hand-out, and again on a reconnect (onConnect).
    if (person !== owner && machineNetwork.needsNetwork(job) && !machineNetwork.othersMayUse(device)) fail(403, 'bot.network_owner_only', machineNetwork.REFUSED);
    // A skill job needs the Link's isolated job sandbox (v0.56.0 and later). An older Link, or one whose version
    // was never read, cannot have it: the job is refused here, with the words the person needs.
    if (String(job.artifact && job.artifact.name) === SKILL_RUNNER_ARTIFACT && !linkCarriesGuarantee(device.agent_version)) {
        fail(409, 'bot.link_too_old', UPDATE_LINK);
    }
    // Run's public-work attestation (item 172), recorded verbatim: only an explicit true counts, and only the
    // ai.activity producer reads it. The same job id sent again with another answer is another job, refused.
    const attested = publicWork === true;
    let { row, created } = await store.put(db, { job: kept.job, inline: kept.inline, inlineEnded: kept.ended, nodeId, project, subject, provider, publicWork: attested, at: now() });
    const sameWork = !created && sameRequest(row, job) && row.project_id === project && row.subject === subject && row.provider === provider
        && (row.public_work === true) === attested;
    const retry = sameWork && row.state === 'failed' && [...store.BUSY_FAULTS, ...store.BOT_FAULTS].includes(row.fault_code);
    // The same request again once the job's ttl ran out, with inline input copies (./input-refs): those copies end at the
    // ttl (store.EXPIRES), so a retry is refused before anything is written or sent. A requeue would write them back
    // already expired: an online device would get the sound past its end, an offline one a placement its first reconnect
    // refuses (bot.input_gone). A repeat of a still-queued job is not sent past it either (its reconnect refuses it the
    // same way). A job the Link took, or that ended otherwise, is answered as before: nothing is sent for it.
    if (sameWork && kept.inline && (retry || (row.state === 'queued' && !row.cancel_requested && row.node_id === nodeId)) && now() >= store.inputsEnd(row)) {
        fail(409, 'bot.input_gone', "the job's ttl ran out, and its inline input with it: send it again as a new job");
    }
    // The same work again after the job was refused before it started (plan 51): a Link's busy nack (not_ready or
    // shutting_down) and Run asks again on another device, or Bot's own refusal on a reconnect. It is queued and sent
    // where that cannot run it twice or meet the same answer again (store.requeue); elsewhere the job stays as it ended.
    if (retry) {
        row = (await store.requeue(db, kept.job, nodeId, now(), kept)) || await store.get(db, job.id);
    }
    if (!created && !sameWork) fail(409, 'bot.job_id_reused', 'this job id already names another job');
    // The same job, held by another device (Run's poller adopts that placement on this code): a racing dispatch that
    // requeued it there first, or a device whose Link already refused it.
    if (!created && row.node_id !== nodeId) fail(409, 'bot.job_id_reused', 'this job is held by another device');
    if (row.state === 'queued' && !row.cancel_requested) {
        // Another person's job is marked so: the Link runs it without the owner's sign-ins (Link v0.65.0).
        if (link && link.sendToDevice(nodeId, jobFrame(job, nodeId, person, person !== owner))) {
            // The job as this dispatch left it: queued and sent. Read again, it could already carry the Link's answer
            // (its ack or nack may land before that read), so a caller would see one of two states for the same send.
            const marked = await store.markSent(db, job.id, now());
            return { job: { ...row, ...marked }, sent: true };
        }
    }
    return { job: await store.get(db, job.id), sent: false };
}

/**
 * What the person typed to their running interactive job (job_stdin, contracts 0.442.0): an agent's own sign-in reads the
 * code its sign-in page shows. Only a running job takes it; `subject`, when the caller names it,
 * must be the job's own. → { job, sent }
 */
async function stdin(db, jobId, { data = '', eof = false, subject = null } = {}, { link } = {}) {
    if (typeof data !== 'string' || Buffer.byteLength(data) > 4096) fail(422, 'bot.invalid_input', 'data is text of at most 4096 bytes');
    const row = await store.get(db, String(jobId));
    if (!row) fail(404, 'bot.job_not_found', 'no such job');
    if (subject != null && row.subject !== subject) fail(403, 'bot.not_owner', 'only the job\'s own person types to it');
    // Only a job that started (its Link said job_started) and has not ended: input sent sooner would be dropped there.
    if (row.state !== 'running' || row.exit_reason != null || row.finished_at != null) fail(409, 'bot.job_not_running', 'the job is not running');
    const sent = !!(link && link.sendToDevice(row.node_id, { type: 'job_stdin', id: row.id, ...(data ? { data } : {}), ...(eof ? { eof: true } : {}) }));
    return { job: row, sent };
}

/** Ask the device to stop the job. A job not yet started is cancelled at once; job_exit still settles it. → { job, sent } */
async function cancel(db, jobId, { link, now = () => Date.now() } = {}) {
    const row = await store.requestCancel(db, String(jobId), now());
    if (!row) fail(404, 'bot.job_not_found', 'no such job');
    let sent = false;
    if (row.sent_at != null && row.exit_reason == null && row.finished_at == null) sent = !!(link && link.sendToDevice(row.node_id, { type: 'job_cancel', id: row.id }));
    return { job: row, sent };
}

/**
 * The device side of the job frames. Every handler takes `link` = { deviceId, send(type, fields), error(code,
 * detail) } for the device's socket; a frame naming a job of another device is answered bot.unknown_job and
 * changes nothing.
 */
function createJobFrames({ db: getDb, usage = null, log = console, now = () => Date.now(), activity = null }) {
    const rings = new Map();   // job id → { nodeId, chunks, bytes, lastSeq, dropped }
    const kick = () => { if (usage) usage.kick(); };

    /** `ack`/`nack` keyed by a job id. */
    async function onAck(link, msg) {
        const db = getDb();
        const row = await store.ofNode(db, String(msg.id || ''), link.deviceId);
        if (!row) return;
        if (msg.type === 'nack') {
            await store.markRefused(db, row.id, String(msg.fault_code || 'nack').slice(0, 64), now(), link.deviceId);
            return;
        }
        await store.markPlaced(db, row.id, now());
        if (row.cancel_requested && row.exit_reason == null) link.send('job_cancel', { id: row.id });
    }

    /** After a device authenticates: resend its unacked jobs (still advertised) and the cancels it may not have seen. */
    async function onConnect(link) {
        const db = getDb();
        const device = await liveDevice(db, link.deviceId);
        if (!device) return;
        const classes = advertisedClasses(device.capabilities);
        const owner = await ownerOfDevice(db, device);
        for (const row of await store.unacked(db, link.deviceId, now())) {
            if (!classes.includes(row.class)) { await store.markRefused(db, row.id, 'bot.class_unadvertised', now()); continue; }
            // Another person's job goes out marked, and only while the machine still lends itself.
            const other = personOf(row.subject) !== owner;
            if (other && !servesOthers(device)) { await store.markRefused(db, row.id, 'bot.not_owner', now()); continue; }
            // The owner may have kept the connection to their own jobs while this one waited: it is not sent, and says why.
            if (other && machineNetwork.needsNetwork(row.job) && !machineNetwork.othersMayUse(device)) {
                await store.markRefused(db, row.id, 'bot.network_owner_only', now(), null, machineNetwork.REFUSED);
                continue;
            }
            // A job whose inline input copy is gone (its ttl ran out, or it went with the account) is never sent without it:
            // a Link that reads only that copy would run it, metered, on no input.
            if (inputRefs.inlineGone(row)) { await store.markRefused(db, row.id, 'bot.input_gone', now()); continue; }
            // The job whole: the inline input copies it still has go with it, for a Link that reads only those.
            const f = jobFrame(inputRefs.sendable(row), link.deviceId, personOf(row.subject), other);
            const { type, ...fields } = f;
            if (link.send(type, fields)) await store.markSent(db, row.id, now());
        }
        for (const { id } of await store.cancelPending(db, link.deviceId)) link.send('job_cancel', { id });
    }

    async function onFrame(link, msg) {
        const v = validate(FRAME, msg);
        if (!v.valid) return link.error('bot.bad_frame', `not a valid ${FRAME} ${msg.type}: ${brief(v.errors)}`);
        switch (msg.type) {
            case 'job_started': return onStarted(link, msg);
            case 'job_stdout': return onStdout(link, msg);
            case 'job_usage': return onUsage(link, msg);
            case 'job_exit': return onExit(link, msg);
            default: return link.error('bot.unknown_message', `unknown type ${msg.type}`);
        }
    }
    const unknown = (link, id) => link.error('bot.unknown_job', `no job ${id} on this device`);

    async function onStarted(link, msg) {
        const db = getDb();
        const row = await store.ofNode(db, msg.id, link.deviceId);
        if (!row) return unknown(link, msg.id);
        await store.markStarted(db, row.id, msg.started_ms, now());
        // It started although a cancel was asked (the cancel crossed it, or the link dropped): ask again.
        if (row.cancel_requested && row.exit_reason == null) link.send('job_cancel', { id: row.id });
        return undefined;
    }

    /** Best effort, never metered: the last 1 MiB per job; a chunk_seq already held is dropped. */
    async function onStdout(link, msg) {
        let ring = rings.get(msg.id);
        if (!ring) {
            if (!await store.ofNode(getDb(), msg.id, link.deviceId)) return unknown(link, msg.id);
            ring = rings.get(msg.id) || { nodeId: link.deviceId, chunks: [], bytes: 0, lastSeq: 0, dropped: false };
            rings.set(msg.id, ring);
            if (rings.size > STDOUT_JOBS) rings.delete(rings.keys().next().value);
        }
        if (ring.nodeId !== link.deviceId) return unknown(link, msg.id);
        if (msg.chunk_seq <= ring.lastSeq) return undefined;
        const bytes = Buffer.byteLength(msg.chunk, 'utf8');
        ring.chunks.push({ seq: msg.chunk_seq, chunk: msg.chunk, bytes });
        ring.bytes += bytes; ring.lastSeq = msg.chunk_seq;
        while (ring.bytes > STDOUT_RING_BYTES) { const old = ring.chunks.shift(); ring.bytes -= old.bytes; ring.dropped = true; }
        return undefined;
    }

    /** The reading for one fully elapsed second, queued once; ignored after job_exit (it is authoritative). */
    async function onUsage(link, msg) {
        const db = getDb();
        let queued = false;
        const known = await db.tx(async (t) => {
            const row = await store.ofNode(t, msg.id, link.deviceId, { lock: true });
            if (!row) return false;
            if (row.exit_reason != null) return true;
            const job = json(row.job, {});
            // Never past the wall-clock cap the payer set: the Link kills the job there.
            if ((msg.second + 1) * 1000 > job.limits.wall_ms) { log.warn(`[Bot] job ${row.id}: job_usage second ${msg.second} beyond limits.wall_ms, not metered`); return true; }
            const startedMs = row.started_ms != null ? Number(row.started_ms) : msg.started_ms;
            if (row.started_ms == null) await store.markStarted(t, row.id, startedMs, now());
            queued = await metering.enqueue(t, metering.secondReading(readingFields(row, startedMs, msg.second)), now());
            await store.advanceUsage(t, row.id, msg.second + 1, now());
            return true;
        });
        if (!known) return unknown(link, msg.id);
        if (queued) kick();
        return undefined;
    }

    /**
     * The authoritative usage: write (or find already written) every second job_exit stands for, settle the job,
     * then job_exit_ack. A second job_exit writes nothing and is acked again.
     */
    async function onExit(link, msg) {
        const db = getDb();
        let counted = null;   // the first succeeded exit of a public-attested job: the ai.activity candidate
        const known = await db.tx(async (t) => {
            const row = await store.ofNode(t, msg.id, link.deviceId, { lock: true });
            if (!row) return false;
            if (row.exit_reason != null) return true;
            const job = json(row.job, {});
            const wallMs = Math.min(msg.usage.wall_ms, job.limits.wall_ms);
            const startedMs = row.started_ms != null ? Number(row.started_ms) : (msg.usage.started_ms ?? null);
            if (wallMs > 0) {
                for (const r of metering.exitReadings({ wallMs, ...readingFields(row, startedMs) })) await metering.enqueue(t, r, now());
                await store.advanceUsage(t, row.id, Math.ceil(wallMs / 1000), now());
            }
            // Why a job the worker could not run failed (job_exit.detail, Contracts 0.457.0), kept for Run to pass on.
            const detail = msg.reason === 'failed' && typeof msg.detail === 'string' && msg.detail.trim() ? noNul(msg.detail).trim().slice(0, 500) : null;
            await store.finish(t, row.id, { reason: msg.reason, code: msg.code, result: noNul(msg.result), wallMs, startedMs, detail, at: now() });
            // AI at work (item 172): only this first exit hands the job over; whether it counts is decided after the
            // commit, with the requester's and the machine owner's current choice (server/events/ai-activity.js).
            const state = store.stateOfExit(msg.reason, msg.code);
            if (activity && state === 'succeeded' && row.public_work === true) {
                const device = await liveDevice(t, link.deviceId);
                counted = { state, wallMs, atMs: now(), publicWork: true, job, requester: personOf(row.subject),
                    machineOwner: device ? await ownerOfDevice(t, device) : null };
            }
            return true;
        });
        if (!known) return unknown(link, msg.id);
        kick();
        if (counted) await activity.afterExit(counted);
        link.send('job_exit_ack', { id: msg.id });
        return undefined;
    }

    function readingFields(row, startedMs, n) {
        return { jobId: row.id, n, startedMs, nodeId: row.node_id, project: row.project_id, subject: row.subject, provider: row.provider };
    }

    /** What is held of a job's stdout (the last 1 MiB), or null. */
    function stdout(jobId) {
        const ring = rings.get(jobId);
        if (!ring) return null;
        return { text: ring.chunks.map((c) => c.chunk).join(''), first_seq: ring.chunks.length ? ring.chunks[0].seq : null, last_seq: ring.lastSeq, truncated: ring.dropped };
    }

    return { onAck, onConnect, onFrame, stdout };
}

module.exports = { noNul, dispatch, cancel, stdin, sandboxOf, createJobFrames, advertisedClasses, linkCarriesGuarantee, versionOf, MIN_SKILL_LINK, SKILL_RUNNER_ARTIFACT, UPDATE_LINK };
