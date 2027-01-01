'use strict';

/**
 * run_jobs (migrations/0004_run_jobs.sql): the dispatcher's record of every job it handed to a device.
 *
 *   queued     stored; sent (again on every reconnect) until the Link acks it
 *   placed     the Link acked it
 *   running    job_started
 *   succeeded / failed / cancelled / expired   from job_exit (exited 0 / exited ≠ 0, limit, stopped, failed /
 *              cancelled / ttl); failed also when the Link nacked it
 *
 * A cancel before job_started marks the row cancelled at once; job_exit, which is authoritative, still sets the
 * final state and is still metered. exit_reason is written once, by the first job_exit: after it no usage frame
 * of the job is metered again. usage_read only moves forward (GREATEST).
 */
const STATE_OF_EXIT = { cancelled: 'cancelled', ttl: 'expired' };
const stateOfExit = (reason, code) => (reason === 'exited' && code === 0 ? 'succeeded' : STATE_OF_EXIT[reason] || 'failed');

const orNull = (v) => (v ? JSON.stringify(v) : null);
/** When an inline input copy of the row `r` stops being sent: the job's own ttl after it was made (as ./args-end.js). */
const EXPIRES = (r) => `${r}.created_at + COALESCE((${r}.job->>'ttl_ms')::bigint, 86400000)`;
/** The same end for a row read back (EXPIRES): from it on, the row's inline input copies are never written or sent again. */
function inputsEnd(row) {
    const job = row && row.job ? (typeof row.job === 'string' ? JSON.parse(row.job) : row.job) : {};
    const ttl = job.ttl_ms == null ? 86400000 : Number(job.ttl_ms);
    return Number(row.created_at) + ttl;
}
/**
 * `inner` (a statement on run_jobs ... RETURNING *, as `u`), and with it the inline input copies of the rows it wrote
 * leave run_job_inputs: a job out of `queued`, or cancelled, is never sent again (unacked), and a requeue writes them again.
 */
const dropping = (inner) => `WITH u AS (${inner}), d AS (DELETE FROM run_job_inputs WHERE job_id IN (SELECT id FROM u)) SELECT * FROM u`;

/**
 * `write(t)` in a transaction that holds the machine's row lock (devices FOR UPDATE): the lock under which a desk lease on
 * an official exit-only machine counts its jobs (domain deskLeases.create), so a job written to the machine and a desk
 * leased there never both take its last room.
 */
const onMachine = (db, nodeId, write) => db.tx(async (t) => {
    await t.maybe('SELECT id FROM devices WHERE id = $1 FOR UPDATE', [nodeId]);
    return write(t);
});

/**
 * Insert a new job; the same id again is a conflict unless it is the same job for the same device. `inline`: the inline
 * input copies `job` leaves out, kept in run_job_inputs (never in run_jobs) until the Link answers or the job's ttl
 * runs out; `inlineEnded`: their { sha256, bytes } (./input-refs.js). → { row, created }
 */
async function put(db, { job, inline = null, inlineEnded = null, nodeId, project = null, subject = null, provider = null, publicWork = false, at }) {
    const row = await onMachine(db, nodeId, (t) => t.maybe(
        `WITH j AS (
            INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, created_at, updated_at, args_inline_ended, public_work)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $8, $10, $11) ON CONFLICT (id) DO NOTHING RETURNING *
         ), i AS (
            INSERT INTO run_job_inputs (job_id, subject, inline, expires_at) SELECT j.id, j.subject, $9::jsonb, ${EXPIRES('j')} FROM j WHERE $9::jsonb IS NOT NULL
         ) SELECT * FROM j`,
        [job.id, nodeId, project, subject, provider, job.class, JSON.stringify(job), at, orNull(inline), orNull(inlineEnded), publicWork === true]));
    if (row) return { row, created: true };
    return { row: await get(db, job.id), created: false };
}

const get = (db, id) => db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
/** The job, only if it belongs to this device: a Link never reads or meters another device's job. */
const ofNode = (db, id, nodeId, { lock = false } = {}) => db.maybe(`SELECT * FROM run_jobs WHERE id = $1 AND node_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, nodeId]);

/**
 * Unacked, uncancelled jobs of a device, oldest first: what a reconnect resends, each with the inline input copies it
 * still has (`args_inline`, null once they expired at `at`).
 */
const unacked = (db, nodeId, at) => db.many(`SELECT r.*, i.inline AS args_inline FROM run_jobs r
    LEFT JOIN run_job_inputs i ON i.job_id = r.id AND i.expires_at > $2
    WHERE r.node_id = $1 AND r.state = 'queued' AND NOT r.cancel_requested ORDER BY r.created_at, r.id`, [nodeId, at]);
/** The inline input copies whose job's ttl ran out by `at` leave. → how many */
const sweepInputs = (db, at) => db.exec('DELETE FROM run_job_inputs WHERE expires_at <= $1', [at]);
/** Jobs a cancel was asked for that the device may still hold (sent, no job_exit yet). */
const cancelPending = (db, nodeId) => db.many(`SELECT id FROM run_jobs WHERE node_id = $1 AND cancel_requested AND sent_at IS NOT NULL AND exit_reason IS NULL AND finished_at IS NULL ORDER BY created_at, id`, [nodeId]);

/** The job went out to its device. → { sent_at, updated_at } as this write left them (null when no such row). */
const markSent = (db, id, at) => db.maybe('UPDATE run_jobs SET sent_at = COALESCE(sent_at, $2), updated_at = $2 WHERE id = $1 RETURNING sent_at, updated_at', [id, at]);
// Every write that takes a job out of `queued`, or cancels it, drops its inline input copies (dropping): only a queued,
// uncancelled row is ever sent again (unacked), and a requeue writes them again from the request.
const markPlaced = (db, id, at) => db.exec(dropping(`UPDATE run_jobs SET state = 'placed', updated_at = $2 WHERE id = $1 AND state = 'queued' RETURNING id`), [id, at]);
/**
 * The Link refused it (nack), or Bot stopped sending it: failed, ended, nothing to meter. `nackedBy` is the device whose
 * Link refused it: that Link remembers the answer and gives it again to the same id, so it is never asked again.
 */
const markRefused = (db, id, faultCode, at, nackedBy = null, detail = null) => db.exec(dropping(
    `UPDATE run_jobs SET state = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END, fault_code = $2, finished_at = $3, updated_at = $3,
            fault_detail = COALESCE($5::text, fault_detail),
            nacked_by = CASE WHEN $4::text IS NULL OR $4::text = ANY(nacked_by) THEN nacked_by ELSE array_append(nacked_by, $4::text) END
     WHERE id = $1 AND state IN ('queued', 'placed', 'cancelled') AND exit_reason IS NULL AND finished_at IS NULL RETURNING id`), [id, faultCode, at, nackedBy, detail]);
/**
 * The Link faults that refuse a job before it is admitted and say "not now": `not_ready` (its worker.caps.max_jobs
 * are running, "worker busy", or its config has not arrived) and `shutting_down`. Nothing of such a job ever ran.
 */
const BUSY_FAULTS = ['not_ready', 'shutting_down'];
/**
 * Bot's own refusals of a queued job on a reconnect (dispatch.js onConnect): the device no longer advertises the class,
 * no longer lends itself, or its owner keeps its internet connection to their own jobs. Bot never had an answer from
 * the Link: it may hold the job if it was sent.
 */
const BOT_FAULTS = ['bot.class_unadvertised', 'bot.not_owner', 'bot.network_owner_only'];
const list = (faults) => faults.map((f) => `'${f}'`).join(', ');
/**
 * A job refused before it started, taken back to `queued` for `nodeId` with the request's own body (an ended row may
 * keep only a long argument's hash, ./args-end.js) in the row's form (`job` without its inline input copies, which go to
 * run_job_inputs again until the Link answers or the job's ttl runs out: input-refs rowForm), and only where sending it again cannot run it twice or
 * meet the same refusal again:
 *   - refused as busy by a Link: to another device whose Link never refused it. The Link that refused it gives the same
 *     nack to the same id again, whatever its slots are now (OpenVibe.Link internal/agent/jobs.go `answers`).
 *   - refused by Bot on a reconnect: to the same device, whose Link answers an id it holds from what it holds and never
 *     runs a job twice; to another device only if it never went out (sent_at NULL), as the first one may hold it.
 * Never a job that was cancelled, started, metered or exited, nor one with inline input copies once the job's ttl ran
 * out at `at` (EXPIRES): they would be written back already expired, sent at once to an online device and refused on an
 * offline one's first reconnect (dispatch.js refuses that retry `bot.input_gone` first). One conditional write, so of
 * two dispatches racing only one requeues it. → the row, or null when it was not requeued.
 */
const requeue = (db, job, nodeId, at, { inline = null, ended = null } = {}) => onMachine(db, nodeId, (t) => t.maybe(`WITH u AS (
    UPDATE run_jobs SET node_id = $2, job = $3, args_ended = NULL, args_inline_ended = $6, state = 'queued', fault_code = NULL, fault_detail = NULL, sent_at = NULL,
            finished_at = NULL, updated_at = $4
     WHERE id = $1 AND state = 'failed' AND NOT cancel_requested AND started_ms IS NULL AND exit_reason IS NULL AND usage_read = 0
       AND NOT ($2::text = ANY(nacked_by))
       AND ($5::jsonb IS NULL OR ${EXPIRES('run_jobs')} > $4)
       AND ((fault_code IN (${list(BUSY_FAULTS)}) AND node_id <> $2::text)
         OR (fault_code IN (${list(BOT_FAULTS)}) AND (node_id = $2::text OR sent_at IS NULL)))
     RETURNING *
    ), i AS (
        INSERT INTO run_job_inputs (job_id, subject, inline, expires_at) SELECT u.id, u.subject, $5::jsonb, ${EXPIRES('u')} FROM u WHERE $5::jsonb IS NOT NULL
        ON CONFLICT (job_id) DO UPDATE SET subject = EXCLUDED.subject, inline = EXCLUDED.inline, expires_at = EXCLUDED.expires_at
    ), d AS (
        DELETE FROM run_job_inputs WHERE $5::jsonb IS NULL AND job_id IN (SELECT id FROM u)
    ) SELECT * FROM u`, [job.id, nodeId, JSON.stringify(job), at, orNull(inline), orNull(ended)]));
/** job_started: keep the first started_ms, but only job_exit may correct an already finished outcome. */
const markStarted = (db, id, startedMs, at) => db.exec(dropping(
    `UPDATE run_jobs SET started_ms = COALESCE(started_ms, $2), state = CASE WHEN exit_reason IS NULL AND finished_at IS NULL THEN 'running' ELSE state END, updated_at = $3
     WHERE id = $1 RETURNING id`), [id, startedMs, at]);
/** A cancel: a job that has not started is cancelled now; a running one ends with its job_exit. → the row */
const requestCancel = (db, id, at) => db.maybe(dropping(
    `UPDATE run_jobs SET cancel_requested = true, state = CASE WHEN state IN ('queued', 'placed') THEN 'cancelled' ELSE state END, updated_at = $2
     WHERE id = $1 RETURNING *`), [id, at]);
/** Seconds queued so far; never moves back. */
const advanceUsage = (db, id, upTo, at) => db.exec('UPDATE run_jobs SET usage_read = GREATEST(usage_read, $2), updated_at = $3 WHERE id = $1', [id, upTo, at]);
/** The first job_exit: final state and exit fields, once. */
const finish = (db, id, { reason, code, result, wallMs, startedMs, detail = null, at }) => db.exec(dropping(
    `UPDATE run_jobs SET state = $2, exit_reason = $3, exit_code = $4, result = $5, wall_ms = $6, started_ms = COALESCE(started_ms, $7),
            finished_at = COALESCE(finished_at, $8), updated_at = $8, fault_detail = COALESCE($9, fault_detail)
     WHERE id = $1 AND exit_reason IS NULL RETURNING id`),
    [id, stateOfExit(reason, code), reason, code, result === undefined || result === null ? null : JSON.stringify(result), wallMs, startedMs, at,
        detail]);

/**
 * A job its machine took and never ended: past its own wall limit (which the Link enforces) by ten minutes, with no
 * job_exit. The machine restarted while it ran, or its Link did. $n is the time now. On 2026-12-23 fourteen of these, some
 * a month old, counted as running and left the shared node no free slot for three days.
 */
const LOST = (row, n) => `(${row}.state IN ('placed', 'running') AND ${row}.exit_reason IS NULL AND ${row}.job->'limits'->>'wall_ms' ~ '^[0-9]{1,12}$'
    AND COALESCE(${row}.started_ms, ${row}.sent_at, ${row}.created_at) + (${row}.job->'limits'->>'wall_ms')::bigint + 600000 < ${n})`;
/** The lost jobs end: cancelled where that was asked, else failed. A job_exit that still comes says how it really ended (finish). → how many */
const endLost = async (db, at) => (await db.many(dropping(
    `UPDATE run_jobs SET state = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END, fault_code = COALESCE(fault_code, 'bot.job_lost'),
            finished_at = COALESCE(finished_at, $1), updated_at = $1 WHERE ${LOST('run_jobs', '$1')} RETURNING id`), [at])).length;

module.exports = { LOST, endLost, put, inputsEnd, get, ofNode, unacked, sweepInputs, cancelPending, markSent, markPlaced, markRefused, BUSY_FAULTS, BOT_FAULTS, requeue, markStarted, requestCancel, advanceUsage, finish, stateOfExit };
