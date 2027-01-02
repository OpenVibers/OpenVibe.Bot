'use strict';
/**
 * A job's big input named by reference (plan-captions-1223 §1, caption system 3/4). A caption job used to carry 10 s
 * of a stream's sound inline (`args.audio_b64`, ~426 KB), and run_jobs kept it until the sweep (./args-end.js). Now an
 * argument may name the input instead:
 *
 *   args.audio = { ref, sha256, bytes, type }     the bytes sit in the short-lived job-inputs store, not in the job
 *
 * Bot never opens the ref: the worker does. Bot hands the worker the job with the ref.
 *
 * For one release a caller may still send the old field beside it (`audio_b64` beside `audio`), so a Link that only
 * reads the old field still works. Then:
 *   - the inline copy must be the very bytes the ref names (SHA-256 and size), or the job is refused: an old and a new
 *     worker never hear different sound;
 *   - the job goes to the device whole every time it is sent: on dispatch, when the same request is sent again, and on
 *     the resend after a reconnect while the Link has not answered it (an old Link gets the sound even when the first
 *     send failed, or went out on a socket that closed before the frame arrived);
 *   - run_jobs never holds the sound: it keeps the job without the copy in `job` and the copy's SHA-256 and size in
 *     `args_inline_ended` (for good: a repeat of the request is still the same request, and GET /jobs/:id shows them).
 *     The copy itself waits in run_job_inputs only while the job may still be sent again: the Link's ack, nack,
 *     job_started or job_exit, a cancel or a refusal by Bot deletes it (./store.js), and so does the end of the job's
 *     own ttl (created_at + ttl_ms: never read after it, swept within a minute) and the account's deletion. A requeue
 *     writes it again from the request, which carries it. A reconnect never sends such a job without its copy: it is
 *     refused `bot.input_gone` instead.
 *   - `args_ended` stays the 6 h sweep's own (NULL until it looked), so another long text of the job still leaves the
 *     row hours after the end, as before.
 *
 * Which argument is a ref: the descriptor openvibe-sdk/job-inputs put() returns, as it is. An object whose keys are
 * `ref`, `sha256`, `bytes` and `type`, optionally `expires_at` (put() adds it), and no other, and whose `ref` is one the
 * store mints (`ji_` and 32 lowercase hex characters, asked of the SDK's isInput()), is a ref: it must be a valid one
 * (isInput(), a media type such as `audio/webm; codecs=opus`, an ISO `expires_at` if any) or the job is refused 422.
 * Any other object is an ordinary argument: a git `{ ref: 'main' }`, a `ref` no store minted, which no worker opens.
 *
 * And a check job's matrix, whatever its axes. Run judges a job's refs only on its own POST /api/v1/jobs (OpenVibe.Run
 * server/jobs/input-refs.js refsOf); the check jobs it makes itself (server/checks/service.js queueJobAdmitted:
 * artifact `openvibe-codes`, `args.kind` 'check') carry one combination of a repository's `strategy.matrix` as
 * `args.matrix`, never checked, and reach Bot through the same POST. Its axes are the repository's own words, so a
 * matrix whose axes are `ref`, `sha256`, `bytes`, `type` and `expires_at` is a matrix: never refused, kept and sent as it
 * is. Only that argument of such a job is plain by what made it; its other arguments, and a `matrix` of any other job,
 * are judged as above.
 */
const { createHash } = require('crypto');
const { isInput } = require('openvibe-sdk/job-inputs');
const { fail, json } = require('../util');

const NEEDED = ['ref', 'sha256', 'bytes', 'type'];
const FIELDS = new Set([...NEEDED, 'expires_at']);
const TYPE_RE = /^[a-z0-9.+-]{1,40}\/[A-Za-z0-9.+-]{1,80}(; ?[A-Za-z0-9.+-]{1,40}=[A-Za-z0-9.+",-]{1,80})*$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const INLINE = '_b64';
const ANY_SHA = '0'.repeat(64);
// Run's check job (see above): its artifact, its kind and the argument that carries the workflow's matrix.
const CHECK_ARTIFACT = 'openvibe-codes';
const CHECK_KIND = 'check';
const MATRIX = 'matrix';

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** A ref the store mints, by the SDK's own grammar: isInput() asked of the ref alone. */
const minted = (ref) => typeof ref === 'string' && isInput({ ref, sha256: ANY_SHA, bytes: 1 });
/** The descriptor's keys and no other (see above), by name: a key that merely joins to the same text is not one. */
const shaped = (v) => NEEDED.every((k) => own(v, k)) && Object.keys(v).every((k) => FIELDS.has(k));
/** An argument that is a ref (see above). After check() it is a valid one: check() refuses every other. */
const isRef = (v) => isObject(v) && shaped(v) && minted(v.ref);
/** Whether `job` is a check job Run made (see above): its `args.matrix` is a workflow's matrix, never a ref. */
const isCheckJob = (job) => Boolean(job && isObject(job.artifact) && job.artifact.name === CHECK_ARTIFACT && isObject(job.args) && job.args.kind === CHECK_KIND);
/** The names of the arguments of `job` that are refs: every ref-shaped one but a check job's matrix. */
function refNames(job) {
    const args = job && job.args;
    if (!isObject(args)) return [];
    const checkJob = isCheckJob(job);
    return Object.keys(args).filter((k) => !(checkJob && k === MATRIX) && isRef(args[k]));
}
const digest = (v) => ({ sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes: Buffer.byteLength(v, 'utf8') });

/** The names of the inline copies a ref of `job` stands beside: `<name>_b64` for every ref `<name>`. */
function inlineCopies(job) {
    const args = job && job.args;
    return refNames(job).filter((k) => own(args, `${k}${INLINE}`)).map((k) => `${k}${INLINE}`);
}

/** Refuse (422 bot.invalid_job) a malformed ref of `job`, or an inline copy that is not the bytes its ref names. */
function check(job) {
    const args = job && job.args;
    for (const k of refNames(job)) {
        const v = args[k];
        if (!isInput(v)) fail(422, 'bot.invalid_job', `args.${k} is an input ref: sha256 must be 64 lowercase hex digits and bytes a whole number above 0`);
        if (typeof v.type !== 'string' || !TYPE_RE.test(v.type)) fail(422, 'bot.invalid_job', `args.${k}.type must be a media type`);
        if (own(v, 'expires_at') && !(typeof v.expires_at === 'string' && ISO_RE.test(v.expires_at) && Number.isFinite(Date.parse(v.expires_at)))) {
            fail(422, 'bot.invalid_job', `args.${k}.expires_at must be an ISO 8601 UTC time`);
        }
    }
    for (const name of inlineCopies(job)) {
        const ref = args[name.slice(0, -INLINE.length)];
        const text = args[name];
        if (typeof text !== 'string' || !B64_RE.test(text)) fail(422, 'bot.invalid_job', `args.${name} must be base64`);
        const bytes = Buffer.from(text, 'base64');
        if (bytes.length !== ref.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
            fail(422, 'bot.invalid_job', `args.${name} is not the input args.${name.slice(0, -INLINE.length)} names`);
        }
    }
}

/**
 * The job as run_jobs keeps it: every inline copy out of `job`, the copies by name (`inline`, for run_job_inputs) and
 * their SHA-256 and size by name (`ended`, for args_inline_ended). → { job, inline, ended } (both null when nothing
 * was left out: the row is the request, as before)
 */
function rowForm(job) {
    const names = inlineCopies(job);
    if (!names.length) return { job, inline: null, ended: null };
    const args = { ...job.args };
    const inline = {};
    const ended = {};
    for (const n of names) { inline[n] = args[n]; ended[n] = digest(args[n]); delete args[n]; }
    return { job: { ...job, args }, inline, ended };
}

/** The job a row sends again (store.unacked): its `job` with the inline copies it still has (`args_inline`) put back. */
function sendable(row) {
    const job = json(row.job, {});
    const inline = json(row.args_inline, null);
    return isObject(inline) && isObject(job.args) ? { ...job, args: { ...job.args, ...inline } } : job;
}

/** Whether a row (store.unacked) was made with inline copies that it no longer has: their ttl ran out, or they were erased. */
function inlineGone(row) {
    const ended = json(row.args_inline_ended, null);
    if (!isObject(ended) || !Object.keys(ended).length) return false;
    const inline = json(row.args_inline, null);
    return !isObject(inline) || Object.keys(ended).some((k) => typeof inline[k] !== 'string');
}

/** Every text the row keeps only as { sha256, bytes }: the inline copies, and the long texts the sweep took. → or null */
function endedOf(row) {
    const inline = json(row.args_inline_ended, null);
    const swept = json(row.args_ended, null);
    if (!isObject(inline)) return swept;
    return { ...inline, ...(isObject(swept) ? swept : {}) };
}

/** The request's own digests under the names a row keeps only as digests, so the two compare (./args-end.js identity). */
function endedLike(args, rowEnded) {
    if (!isObject(args) || !isObject(rowEnded)) return null;
    const out = {};
    for (const k of Object.keys(rowEnded)) if (typeof args[k] === 'string') out[k] = digest(args[k]);
    return out;
}

module.exports = { isRef, refNames, check, rowForm, sendable, inlineGone, endedOf, endedLike };
