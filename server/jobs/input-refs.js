'use strict';
/**
 * A job's big input named by reference (plan-captions-1223 §1, caption system 3/4). A caption job used to carry 10 s
 * of a stream's sound inline (`args.audio_b64`, ~426 KB), and run_jobs kept it until the sweep (./args-end.js). Now an
 * argument may name the input instead:
 *
 *   args.audio = { ref, sha256, bytes, type }     the bytes sit in the short-lived job-inputs store, not in the job
 *
 * Bot never opens the ref: the worker does. Bot hands the worker the job with the ref, and keeps only the ref in its row.
 *
 * For one release a caller may still send the old field beside it (`audio_b64` beside `audio`), so a Link that only
 * reads the old field still works. Then:
 *   - the inline copy must be the very bytes the ref names (SHA-256 and size), or the job is refused: an old and a new
 *     worker never hear different sound;
 *   - the job goes to the device whole on its first send (and when the same request is sent again), but the row keeps
 *     the ref and only the SHA-256 and size of the inline text in args_ended, as an ended job does (./args-end.js), so
 *     the repeat of the request is still the same request. A resend on a reconnect carries the ref only.
 *
 * An object is a ref only when its keys are exactly these four; any other object is an ordinary argument, as before.
 * The ref and its type follow the grammar of Run, the only caller (OpenVibe.Run server/jobs/input-refs.js): a job Run
 * took is never refused here for a ref Run found good (a media type with parameters, `audio/webm; codecs=opus`).
 *
 * The sweep (./args-end.js) only looks at a row whose args_ended is NULL. So when another long text stands beside an
 * inline copy, the row is kept as the request, as before, and the sweep takes both texts out hours after the end: a row
 * that set args_ended here would keep that other text for good.
 */
const { createHash } = require('crypto');
const { fail } = require('../util');
const { LONG_BYTES } = require('./args-end');

const KEYS = ['bytes', 'ref', 'sha256', 'type'];
const REF_RE = /^[A-Za-z0-9._:-]{1,200}$/;   // opaque: never a URL, a path or a credential (no `/`)
const SHA_RE = /^[0-9a-f]{64}$/;
const TYPE_RE = /^[a-z0-9.+-]{1,40}\/[A-Za-z0-9.+-]{1,80}(; ?[A-Za-z0-9.+-]{1,40}=[A-Za-z0-9.+",-]{1,80})*$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const INLINE = '_b64';

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isRef = (v) => isObject(v) && Object.keys(v).sort().join() === KEYS.join();
const digest = (v) => ({ sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes: Buffer.byteLength(v, 'utf8') });

/** The names of the inline copies a ref stands beside: `<name>_b64` for every ref `<name>`. */
function inlineCopies(args) {
    if (!isObject(args)) return [];
    return Object.keys(args).filter((k) => isRef(args[k]) && Object.prototype.hasOwnProperty.call(args, `${k}${INLINE}`)).map((k) => `${k}${INLINE}`);
}

/** Refuse (422 bot.invalid_job) a malformed ref, or an inline copy that is not the bytes its ref names. */
function check(args) {
    if (!isObject(args)) return;
    for (const [k, v] of Object.entries(args)) {
        if (!isRef(v)) continue;
        if (typeof v.ref !== 'string' || !REF_RE.test(v.ref)) fail(422, 'bot.invalid_job', `args.${k}.ref is not a job input reference`);
        if (typeof v.sha256 !== 'string' || !SHA_RE.test(v.sha256)) fail(422, 'bot.invalid_job', `args.${k}.sha256 must be 64 lowercase hex digits`);
        if (!Number.isSafeInteger(v.bytes) || v.bytes < 1) fail(422, 'bot.invalid_job', `args.${k}.bytes must be a whole number above 0`);
        if (typeof v.type !== 'string' || !TYPE_RE.test(v.type)) fail(422, 'bot.invalid_job', `args.${k}.type must be a media type`);
    }
    for (const name of inlineCopies(args)) {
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
 * The job as run_jobs keeps it: every inline copy left out, and its SHA-256 and size under its name for args_ended.
 * → { job, ended } (ended null when nothing was left out: the row is the request, as before)
 */
function rowForm(job) {
    const names = inlineCopies(job && job.args);
    if (!names.length) return { job, ended: null };
    // Another long text stays for the sweep, which skips a row whose args_ended is set: the row is the request.
    const longOther = Object.entries(job.args).some(([k, v]) => !names.includes(k) && typeof v === 'string' && Buffer.byteLength(v, 'utf8') > LONG_BYTES);
    if (longOther) return { job, ended: null };
    const args = { ...job.args };
    const ended = {};
    for (const n of names) { ended[n] = digest(args[n]); delete args[n]; }
    return { job: { ...job, args }, ended };
}

/** The request's own digests under the names a row keeps only as digests, so the two compare (./args-end.js identity). */
function endedLike(args, rowEnded) {
    if (!isObject(args) || !isObject(rowEnded)) return null;
    const out = {};
    for (const k of Object.keys(rowEnded)) if (typeof args[k] === 'string') out[k] = digest(args[k]);
    return out;
}

module.exports = { isRef, check, rowForm, endedLike };
