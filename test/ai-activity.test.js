'use strict';
// Item 172 (Bot producer): a job's first succeeded exit queues one anonymous public ai.activity
// (kind, site, minute-rounded time, jobs/minutes counts — never a machine, project, subject,
// provider or result). Failed/cancelled/expired jobs queue none.
const assert = require('node:assert/strict');
const { activityOf, emitActivity } = require('../server/events/ai-activity');

const AT = Date.parse('2026-12-20T10:00:37.123Z');

assert.deepStrictEqual(
    activityOf({ state: 'succeeded', wallMs: 61000, atMs: AT }),
    { kind: 'job.completed', site: 'bot', at: '2026-12-20T10:00:00.000Z', counts: { jobs: 1, minutes: 1 }, actor: null },
    'a succeeded job is anonymous, minute-rounded counts only');
assert.equal(activityOf({ state: 'succeeded', wallMs: 10000, atMs: AT }).counts.minutes, 0, 'minutes round like counts do');

for (const state of ['failed', 'cancelled', 'expired', 'running', 'queued', 'placed']) {
    assert.equal(activityOf({ state, wallMs: 61000, atMs: AT }), null, `${state} names nothing`);
}
assert.equal(activityOf(null), null);

(async () => {
    const sent = [];
    const outbox = { emitIn: async (t, env) => { sent.push(env); return env; } };
    const env = await emitActivity(outbox, {}, { state: 'succeeded', wallMs: 125000, atMs: AT, jobId: 'job_secret' });
    assert.equal(sent.length, 1);
    assert.equal(env.event_type, 'ai.activity');
    assert.equal(env.visibility, 'public');
    assert.deepStrictEqual(env.actor, { type: 'service', id: 'bot' });
    assert.equal(env.payload.counts.minutes, 2);
    assert.ok(!JSON.stringify(env.payload).includes('job_secret'), 'no job id in the public payload');
    assert.equal(await emitActivity(outbox, {}, { state: 'failed', wallMs: 1000, atMs: AT, jobId: 'job_secret' }), null);
    assert.equal(sent.length, 1, 'a failed job queued nothing');
    console.log('ai-activity (bot): succeeded job counts once, anonymously; failures never count');
})().catch((e) => { console.error(e); process.exit(1); });
