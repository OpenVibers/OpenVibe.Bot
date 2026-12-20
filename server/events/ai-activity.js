'use strict';
/**
 * Bot's ai.activity producer (plan-ai-activity-1217, item 172): when a job first finishes
 * succeeded, queue one anonymous public activity event in the same transaction — kind, site,
 * minute-rounded time and counts (jobs, minutes) only. Never a machine, project, subject,
 * provider or result: Network's consent-scoped rollups count community-machine work without
 * learning whose machine did it or what it ran. Failed/cancelled/expired jobs name nothing.
 */

const minuteOf = (ms) => {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    d.setUTCSeconds(0, 0);
    return d.toISOString();
};

/** The public ai.activity payload for a finished job, or null when it must not be counted. */
function activityOf(input = {}) {
    const { state, wallMs, atMs } = input || {};
    if (state !== 'succeeded') return null;
    const at = minuteOf(atMs);
    if (!at) return null;
    return {
        kind: 'job.completed',
        site: 'bot',
        at,
        counts: { jobs: 1, minutes: Math.round((Number(wallMs) || 0) / 60000) },
        actor: null,
    };
}

/** Queue the activity event inside the transaction that settled the job. */
async function emitActivity(outbox, t, input = {}) {
    const { state, wallMs, atMs, jobId } = input || {};
    const payload = activityOf({ state, wallMs, atMs });
    if (!payload || !outbox || !jobId) return null;
    return await outbox.emitIn(t, {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'bot' },
        subject: { type: 'job', id: jobId },
        visibility: 'public',
        priority: 'low',
        payload,
    });
}

module.exports = { activityOf, emitActivity, minuteOf };
