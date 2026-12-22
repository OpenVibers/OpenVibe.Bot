'use strict';
/**
 * A job's long text arguments leave its row once the job has surely ended (migrations/0054_job_args_end.sql, a trigger):
 * the text is taken out of job.args and the row's args_ended keeps its SHA-256 and size under its name. identity() is
 * what two requests for one job id are compared on: each argument typed, a text over the limit by its hash and size
 * (whether the row still holds it or only args_ended does), anything else as itself. So a repeat of an ended job is
 * still the same job, and a JSON object shaped like the record is never mistaken for the text it describes.
 */
const { createHash } = require('crypto');

const LONG_BYTES = 4096;   // the trigger's own limit

const isLong = (v) => typeof v === 'string' && Buffer.byteLength(v, 'utf8') > LONG_BYTES;
/** What args_ended keeps of a text: the same as the trigger's sha256(convert_to(…, 'UTF8')) and octet_length. */
const digest = (v) => ({ sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes: Buffer.byteLength(v, 'utf8') });
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The job as its identity: `argsEnded` is the row's args_ended (null for a request, or a row that still holds them). */
function identity(job, argsEnded = null) {
    if (!isObject(job) || !isObject(job.args)) return job;
    const args = {};
    for (const [k, v] of Object.entries(job.args)) args[k] = isLong(v) ? { text: digest(v) } : { json: v };
    if (isObject(argsEnded)) for (const [k, d] of Object.entries(argsEnded)) args[k] = { text: { sha256: d.sha256, bytes: Number(d.bytes) } };
    return { ...job, args };
}

module.exports = { identity, digest, LONG_BYTES };
