'use strict';
// Only an input the job treats as a stored descriptor compares by content.
const assert = require('node:assert/strict');
const { createJobInputs } = require('openvibe-sdk/job-inputs');
const { identity, LONG_BYTES } = require('../server/jobs/args-end');
const refs = require('../server/jobs/input-refs');

(async () => {
    const inputs = createJobInputs();
    const put = () => inputs.put(Buffer.from('sample'), { scope: 'svc:run', type: 'audio/wav' });
    const a = await put(), b = await put();
    assert.notEqual(a.ref, b.ref);
    const key = (args, artifact = 'example') => {
        const job = { args, artifact: { name: artifact } };
        refs.check(job);
        return identity(args, null, job);
    };
    assert.deepEqual(key({ audio: a }), key({ audio: b }), 'a new put of the same bytes is one request');
    assert.deepEqual(key({ audio: a }), key({ audio: { ...b, expires_at: '2031-01-01T00:00:00Z' } }));
    for (const change of [{ type: 'audio/webm' }, { bytes: b.bytes + 1 }, { sha256: '0'.repeat(64) }]) {
        assert.notDeepEqual(key({ audio: a }), key({ audio: { ...b, ...change } }));
    }
    for (const v of [{ ...a, ref: 'main' }, { ...a, ref: 'ji_release' }, { ...a, extra: 1 }, { ref: a.ref, sha256: a.sha256, bytes: a.bytes }]) {
        assert.deepEqual(key({ data: v }).data, { json: v }, 'plain JSON stays literal');
    }
    const check = (matrix, audio) => key({ kind: 'check', matrix, audio }, 'openvibe-codes');
    assert.notDeepEqual(check(a, a), check(b, a), 'a workflow matrix is literal even when all axes resemble a descriptor');
    assert.deepEqual(check(a, a), check(a, b), 'only the matrix is special');
    assert.deepEqual(key({ matrix: a }), key({ matrix: b }), 'ordinary jobs may have an input called matrix');
    const long = 'x'.repeat(LONG_BYTES + 1);
    const digest = identity({ note: long }).note.text;
    assert.deepEqual(identity({ note: long }), identity({}, { note: digest }));
    assert.notDeepEqual(identity({ note: digest }), identity({}, { note: digest }));
    console.log('job input retry identity: descriptors by content, non-store refs and check matrices literal');
})().catch((e) => { console.error(e); process.exitCode = 1; });
