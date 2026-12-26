'use strict';
/**
 * Bot's ai.activity producer (plan-ai-activity-1217, item 172). A job's first succeeded exit counts as one anonymous
 * INTERNAL raw ai.activity@1 event only when every one of these holds, checked at that exit:
 *
 *   - BOT_AI_ACTIVITY is on (config.aiActivity.enabled; off by default);
 *   - OpenVibe.Run, the payer, attested the job as public work when it dispatched it (`public_work: true` on
 *     POST /api/v1/jobs from svc:run only, recorded on the job row, migration 0057). Success, machine ownership and
 *     consent to lend (shared_jobs) prove nothing about publicity; a job without the attestation is unknown work;
 *   - the job is AI work whose kind Bot can name truthfully (kindOf): a `code` job is a coding_task, a skill job
 *     (the openvibe-skill-runner artifact) is agent_work; any other function, browser, linux, desktop or gpu job
 *     names nothing, because Bot cannot tell what it did;
 *   - a person asked for it (a `user:usr_…` subject) and the machine has a known owner, and Network answers, fresh at
 *     this exit, that the requester AND the machine's owner (the same person for an owned job, the lender for a lent
 *     one) both have "Show my AI activity" on. A stored bit is never consent: a switch turned off before the exit
 *     counts nothing, and a failed, partial or slow check (no answer within 3 s) counts nothing.
 *
 * The event names nobody (actor null) and carries no job id, subject, machine, project, result or exact time: the
 * payload `at`, the envelope `timestamp` and the time inside the envelope's `event_id` ULID are all the minute the
 * job ended, and the envelope has its own random trace_id so the SDK's batch trace stamping cannot link it to the
 * job's other envelopes. Raw events stay internal for Network's cohort-floored rollups; delivery needs `ai.activity`
 * in Bot's Contracts manifest eventsProduced (Events allows a declared foreign type as that exact type).
 *
 * At most once: only the transaction that writes a job's first exit hands a candidate over, and the event is queued
 * after that commit and the consent answer, so a resent job_exit counts nothing. A crash between the two loses the
 * count, never doubles it.
 */

const crypto = require('crypto');
const { ids } = require('openvibe-contracts');

const MINUTE_MS = 60000;
// server/jobs/dispatch.js SKILL_RUNNER_ARTIFACT (not required from there: dispatch.js requires this module).
const SKILL_RUNNER_ARTIFACT = 'openvibe-skill-runner';

const minuteMsOf = (ms) => {
    const n = Number(ms);
    if (!Number.isFinite(n) || Number.isNaN(new Date(n).getTime())) return null;
    return Math.floor(n / MINUTE_MS) * MINUTE_MS;
};
const minuteOf = (ms) => {
    const m = minuteMsOf(ms);
    return m == null ? null : new Date(m).toISOString();
};

/** The ai.activity@1 kind a platform.job@1 truthfully is, or null when Bot cannot tell (it then counts nothing). */
function kindOf(job) {
    if (!job || typeof job !== 'object') return null;
    if (job.class === 'code') return 'coding_task';
    if (job.class === 'function' && job.artifact && job.artifact.name === SKILL_RUNNER_ARTIFACT) return 'agent_work';
    return null;
}

/** The ai.activity@1 payload for a finished job, or null when it must not be counted. */
function activityOf(input = {}) {
    const { state, wallMs, atMs, publicWork, kind } = input || {};
    if (state !== 'succeeded' || publicWork !== true) return null;
    if (kind !== 'coding_task' && kind !== 'agent_work') return null;
    const at = minuteOf(atMs);
    if (!at) return null;
    return {
        kind,
        site: 'bot',
        at,
        // Every started minute of the work counts (61 s is 2 minutes), as main's producer and Billing's per-second
        // usage do: rounding to nearest would drop up to half a minute of real work from every job.
        counts: { actions: 1, minutes: Math.ceil(Math.max(0, Number(wallMs) || 0) / MINUTE_MS) },
        actor: null,
    };
}

/** The internal envelope for a payload: every time it carries is the payload's minute. */
function envelopeOf(payload) {
    const minute = Date.parse(payload.at);
    return {
        event_id: `evt_${ids.ulid(minute)}`,
        event_type: 'ai.activity',
        version: 1,
        source: 'bot',
        timestamp: payload.at,
        actor: { type: 'service', id: 'bot' },
        subject: { type: 'service', id: 'bot' },
        visibility: 'internal',
        priority: 'low',
        trace_id: crypto.randomBytes(16).toString('hex'),
        payload,
    };
}

/**
 * afterExit({ state, wallMs, atMs, publicWork, job, requester, machineOwner }) → the queued envelope, or null.
 * `consent` is server/network.js createAiActivityConsent (null: nobody can be asked, so nothing counts).
 */
function createActivityProducer({ outbox = null, consent = null, enabled = false, log = console } = {}) {
    async function afterExit(candidate = {}) {
        if (!enabled || !outbox || !consent || !candidate) return null;
        const payload = activityOf({ ...candidate, kind: kindOf(candidate.job) });
        if (!payload) return null;
        const { requester, machineOwner } = candidate;
        // A service's job, or a machine with no known owner: nobody who could have chosen to be counted.
        if (typeof requester !== 'string' || !requester || typeof machineOwner !== 'string' || !machineOwner) return null;
        const people = [...new Set([requester, machineOwner])];
        let choices;
        try {
            choices = await consent.showsAiActivity(people);
        } catch (e) {
            log.warn(`[Bot] ai.activity not counted: the AI activity check failed (${e && e.message})`);
            return null;
        }
        if (!choices || !people.every((p) => choices.get(p) === true)) return null;
        try {
            return await outbox.emit(envelopeOf(payload));
        } catch (e) {
            log.warn(`[Bot] ai.activity not queued: ${e && e.message}`);
            return null;
        }
    }
    return { afterExit };
}

module.exports = { activityOf, envelopeOf, kindOf, createActivityProducer, minuteOf, SKILL_RUNNER_ARTIFACT };
