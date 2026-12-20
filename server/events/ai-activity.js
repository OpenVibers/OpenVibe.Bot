'use strict';
/**
 * Bot's ai.activity producer (plan-ai-activity-1217, item 172): when a job first finishes
 * succeeded AND its dispatch carried the public-work attestation, queue one anonymous INTERNAL
 * raw ai.activity event in the same transaction — pinned ai.activity@1 shape (kind coding_task,
 * counts.actions/minutes), minute-rounded time. Success and consent to lend (shared_jobs) prove
 * nothing about publicity: only the recorded attestation (`public_work`, migration 0054, set by
 * the dispatching service alone) counts, for owned and lent jobs alike; private or unknown work
 * names nothing, and failed/cancelled/expired jobs name nothing. The envelope names only the bot
 * service — no job id, subject, machine, project or result — and carries its own preset trace_id
 * so the SDK's batch trace stamping cannot link it to the job's other envelopes. Raw events stay
 * internal for Network's cohort-floored rollups. Delivery needs `ai.activity` declared in Bot's
 * Contracts manifest eventsProduced (Events auto-grants declared foreign types).
 */

const crypto = require('crypto');

const minuteOf = (ms) => {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    d.setUTCSeconds(0, 0);
    return d.toISOString();
};

/** The ai.activity@1 payload for a finished job, or null when it must not be counted. */
function activityOf(input = {}) {
    const { state, wallMs, atMs, publicWork } = input || {};
    if (state !== 'succeeded' || publicWork !== true) return null;
    const at = minuteOf(atMs);
    if (!at) return null;
    return {
        kind: 'coding_task',
        site: 'bot',
        at,
        counts: { actions: 1, minutes: Math.round((Number(wallMs) || 0) / 60000) },
        actor: null,
    };
}

/** Queue the activity event inside the transaction that settled the job. */
async function emitActivity(outbox, t, input = {}) {
    const { state, wallMs, atMs, publicWork } = input || {};
    const payload = activityOf({ state, wallMs, atMs, publicWork });
    if (!payload || !outbox) return null;
    return await outbox.emitIn(t, {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'bot' },
        subject: { type: 'service', id: 'bot' },
        visibility: 'internal',
        priority: 'low',
        trace_id: crypto.randomBytes(16).toString('hex'),
        payload,
    });
}

module.exports = { activityOf, emitActivity, minuteOf };
