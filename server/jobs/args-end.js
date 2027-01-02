'use strict';
/**
 * A job's long text arguments leave its row some hours after the job ended (migrations/0054_job_args_end.sql). Until
 * 2026-12-22 every row kept them for good: a caption job carries 10 s of a stream's sound (~420 KB), about 60,000 of them
 * a week, 54 GB in this table and people's voices with no end date.
 *
 * When: KEEP_MS after the row last changed, and KEEP_MS after the job's own ttl ran out. Nothing reads an ended job's
 * arguments again: only a queued,
 * uncancelled row is sent or sent again (store.unacked), and job_exit, a cancel and the metering never touch args. So there is
 * no need to ask any worker first, and an end that is settled late still finds everything it uses in the row.
 *
 * What stays: args_ended keeps the SHA-256 and size of each text under its name, so a repeat of the request is still the
 * same request (identity below). '{}' means nothing in the row was long; NULL, that it has not been looked at.
 *
 * Jobs created before SINCE are left alone, whatever touches their row later. GET /jobs/:id shows the hashes in
 * args_ended once the texts are gone (server/jobs/index.js presentJob).
 */
const { identity: inputIdentity, LONG_BYTES } = require('openvibe-sdk/job-inputs');
const { refNames } = require('./input-refs');

const KEEP_MS = 6 * 3600_000;
const SINCE = Date.UTC(2026, 11, 22, 13);
const BATCH = 50;          // ~20 MB of sound read at a time
const EVERY_MS = 10 * 60_000;

// Compare retries by the SDK's content identity, including texts the sweep removed. The SDK also
// recognises looser descriptor shapes. Only a ref Bot actually handles is an input here: a check
// matrix, a non-store ref and objects with extra fields are literal JSON.
function identity(args, ended = null, job = { args }) {
    const out = inputIdentity(args, ended);
    if (!args || typeof args !== 'object' || Array.isArray(args)) return out;
    const refs = new Set(refNames(job));
    for (const [name, value] of Object.entries(out)) {
        if (value.input && !refs.has(name)) out[name] = { json: args[name] };
    }
    return out;
}

const SWEEP = `
    WITH due AS MATERIALIZED (
        SELECT id, job FROM run_jobs
        WHERE args_ended IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'expired') AND updated_at >= $1 AND updated_at <= $2
          AND created_at >= $1 AND created_at + COALESCE((job->>'ttl_ms')::bigint, 86400000) <= $2
        ORDER BY updated_at, id LIMIT $3 FOR UPDATE SKIP LOCKED
    ), cut AS (
        SELECT due.id, array_agg(a.k) FILTER (WHERE a.k IS NOT NULL) AS names,
               COALESCE(jsonb_object_agg(a.k, jsonb_build_object('sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'),
                   'bytes', octet_length(a.v #>> '{}'))) FILTER (WHERE a.k IS NOT NULL), '{}'::jsonb) AS ended
        FROM due LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(due.job->'args') = 'object' THEN due.job->'args' ELSE '{}'::jsonb END) AS a(k, v)
             ON jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > ${LONG_BYTES}
        GROUP BY due.id
    )
    UPDATE run_jobs r SET args_ended = cut.ended,
           job = CASE WHEN cut.names IS NULL THEN r.job ELSE jsonb_set(r.job, '{args}', (r.job->'args') - cut.names) END
    FROM cut WHERE r.id = cut.id RETURNING r.id`;

/** Every due row, a batch per statement, oldest first; at most `batches` of them in one go. → rows looked at */
async function sweep(db, { now = Date.now(), since = SINCE, batch = BATCH, batches = 400 } = {}) {
    let rows = 0;
    for (let i = 0; i < batches; i++) {
        const done = await db.many(SWEEP, [since, now - KEEP_MS, batch]);
        rows += done.length;
        if (done.length < batch) break;
    }
    return rows;
}

/** The sweep every ten minutes, never two at once. → its timer, for clearInterval */
function start(db, { log = console } = {}) {
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await sweep(db); } catch (e) { log.warn(`[Bot] ended jobs' arguments: ${e.code || e.message}`); }
        running = false;
    }, EVERY_MS);
    if (timer.unref) timer.unref();
    return timer;
}

module.exports = { identity, sweep, start, LONG_BYTES, KEEP_MS, SINCE };
