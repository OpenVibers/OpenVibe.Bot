'use strict';
// Run's job state reads have their own bucket (12-09: Run mirrors every open job from GET /api/v1/jobs/:id once a
// second; counted in every GET's bucket of 3,000 an hour, one job running an hour went past it, 3,246 refusals in 15
// minutes, and a job the machine had already failed stayed "placed" in Run and "queued" in Codes). With every GET's
// bucket set tiny, the dispatcher's state reads still answer, while any other GET is still limited.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BOT_LIMITS_MINUTE: '3', BOT_LIMITS_HOUR: '3', BOT_LIMITS_JOB_STATE_MINUTE: '1000', BOT_LIMITS_JOB_STATE_HOUR: '1000' } });
    try {
        await check('the dispatcher reads job states past the general read limit; other reads are still limited', async () => {
            const run = (p) => t.call('GET', p, { cap: ['bot.job.dispatch'], sub: 'svc:run' });
            const codes = [];
            for (let i = 0; i < 12; i += 1) codes.push((await run('/api/v1/jobs/job_00000000000000000000000000')).status);
            assert.deepStrictEqual([...new Set(codes)], [404], `every state read answers (no job, 404), never 429: ${codes.join(',')}`);
            const reads = [];
            for (let i = 0; i < 6; i += 1) reads.push((await t.call('GET', '/api/v1/robots', { cap: ['bot.*'], sub: 'svc:other' })).status);
            assert.ok(reads.includes(429), `another GET still meets the general limit: ${reads.join(',')}`);
        });
    } finally { await t.close(); }
    done();
})();
