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
 *
 * A job's long text arguments leave the row once it has surely ended (migrations/0054_job_args_end.sql: job_exit, a
 * nack, or an end before anything was sent); args_ended then keeps each one's SHA-256 and size (./ended-args).
 * sends_unsettled counts the sends begun (beginSend, committed before the frame can go out) whose outcome settleSend has
 * not recorded: above 0 the frame may be at the Link, as when sent_at is set (NULL on rows older than the column: unknown).
 */
const STATE_OF_EXIT = { cancelled: 'cancelled', ttl: 'expired' };
const stateOfExit = (reason, code) => (reason === 'exited' && code === 0 ? 'succeeded' : STATE_OF_EXIT[reason] || 'failed');

/** Insert a new job; the same id again is a conflict unless it is the same job for the same device. → { row, created } */
async function put(db, { job, nodeId, project = null, subject = null, provider = null, at }) {
    const row = await db.maybe(
        `INSERT INTO run_jobs (id, node_id, project_id, subject, provider, class, job, state, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $8) ON CONFLICT (id) DO NOTHING RETURNING *`,
        [job.id, nodeId, project, subject, provider, job.class, JSON.stringify(job), at]);
    if (row) return { row, created: true };
    return { row: await get(db, job.id), created: false };
}

const get = (db, id) => db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
/** The job, only if it belongs to this device: a Link never reads or meters another device's job. */
const ofNode = (db, id, nodeId, { lock = false } = {}) => db.maybe(`SELECT * FROM run_jobs WHERE id = $1 AND node_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, nodeId]);

/** Unacked, uncancelled jobs of a device, oldest first: what a reconnect resends. */
const unacked = (db, nodeId) => db.many(`SELECT * FROM run_jobs WHERE node_id = $1 AND state = 'queued' AND NOT cancel_requested ORDER BY created_at, id`, [nodeId]);
/** Jobs a cancel was asked for that the device may still hold (sent or maybe sent, no job_exit yet). */
const cancelPending = (db, nodeId) => db.many(`SELECT id FROM run_jobs WHERE node_id = $1 AND cancel_requested AND (sent_at IS NOT NULL OR sends_unsettled > 0)
     AND exit_reason IS NULL AND finished_at IS NULL ORDER BY created_at, id`, [nodeId]);
/** Whether the device may hold the job: its frame went out, or a send of it began and its outcome is not recorded. */
const maybeSent = (row) => row.sent_at != null || Number(row.sends_unsettled) > 0;

/** A send of a queued, uncancelled job begins: +1, on its own, before the frame can go out. → whether it may go */
const beginSend = async (db, id, nodeId) => !!await db.maybe(
    `UPDATE run_jobs SET sends_unsettled = sends_unsettled + 1 WHERE id = $1 AND node_id = $2 AND state = 'queued' AND NOT cancel_requested
     RETURNING id`, [id, nodeId]);
/** That send's outcome, recorded in the transaction that sent it or not: -1 (NULL, unknown, stays so), and sent_at when the frame went out. */
const settleSend = (db, id, at, sent) => db.exec(
    `UPDATE run_jobs SET sends_unsettled = CASE WHEN sends_unsettled > 0 THEN sends_unsettled - 1 ELSE sends_unsettled END,
            sent_at = CASE WHEN $3 THEN COALESCE(sent_at, $2) ELSE sent_at END, updated_at = CASE WHEN $3 THEN $2 ELSE updated_at END
     WHERE id = $1`, [id, at, sent]);
const markPlaced = (db, id, at) => db.exec(`UPDATE run_jobs SET state = 'placed', updated_at = $2 WHERE id = $1 AND state = 'queued'`, [id, at]);
/**
 * Bot stopped sending it (`nacked` false), or the Link refused it (a nack, `nacked` true): failed, ended, nothing to meter.
 * Only the Link's own refusal is its end for sure, so only a nack lets a sent job's long arguments go (args_ended '{}',
 * filled in by the trigger); a Link may still hold a job Bot stopped sending.
 *
 * A nack after Bot's own refusal (failed or cancelled, finished, never started) confirms that end: it settles the
 * retention only, and the first refusal's state, fault_code and finished_at stay. Nothing changes once a job_exit was
 * taken (exit_reason: the Link's proven end, already settled) or once the job started (only its job_exit ends it).
 */
const markRefused = (db, id, faultCode, at, { nacked = false } = {}) => db.exec(
    `UPDATE run_jobs SET state = CASE WHEN finished_at IS NULL THEN CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END ELSE state END,
            fault_code = CASE WHEN finished_at IS NULL THEN $2 ELSE fault_code END,
            finished_at = COALESCE(finished_at, $3), updated_at = $3,
            args_ended = CASE WHEN $4 THEN COALESCE(args_ended, '{}'::jsonb) ELSE args_ended END
     WHERE id = $1 AND exit_reason IS NULL
       AND ((state IN ('queued', 'placed', 'cancelled') AND finished_at IS NULL)
         OR ($4 AND finished_at IS NOT NULL AND started_ms IS NULL AND state IN ('failed', 'cancelled')))`, [id, faultCode, at, nacked]);
/** job_started: the first started_ms is kept (it anchors every second); running unless job_exit already came. */
const markStarted = (db, id, startedMs, at) => db.exec(
    `UPDATE run_jobs SET started_ms = COALESCE(started_ms, $2), state = CASE WHEN exit_reason IS NULL THEN 'running' ELSE state END, updated_at = $3
     WHERE id = $1`, [id, startedMs, at]);
/** A cancel: a job that has not started is cancelled now; a running one ends with its job_exit. → the row */
const requestCancel = (db, id, at) => db.maybe(
    `UPDATE run_jobs SET cancel_requested = true, state = CASE WHEN state IN ('queued', 'placed') THEN 'cancelled' ELSE state END, updated_at = $2
     WHERE id = $1 RETURNING *`, [id, at]);
/** Seconds queued so far; never moves back. */
const advanceUsage = (db, id, upTo, at) => db.exec('UPDATE run_jobs SET usage_read = GREATEST(usage_read, $2), updated_at = $3 WHERE id = $1', [id, upTo, at]);
/** The first job_exit: final state and exit fields, once. */
const finish = (db, id, { reason, code, result, wallMs, startedMs, detail = null, at }) => db.exec(
    `UPDATE run_jobs SET state = $2, exit_reason = $3, exit_code = $4, result = $5, wall_ms = $6, started_ms = COALESCE(started_ms, $7),
            finished_at = COALESCE(finished_at, $8), updated_at = $8, fault_detail = COALESCE($9, fault_detail)
     WHERE id = $1 AND exit_reason IS NULL`,
    [id, stateOfExit(reason, code), reason, code, result === undefined || result === null ? null : JSON.stringify(result), wallMs, startedMs, at,
        detail]);

module.exports = { put, get, ofNode, unacked, cancelPending, maybeSent, beginSend, settleSend, markPlaced, markRefused, markStarted, requestCancel, advanceUsage, finish, stateOfExit };
