'use strict';
// Local UI bookkeeping only: exercise the page's close callback against invented
// map entries, with no connected socket, game, device or request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const view = read('stage-view.js');
const close = view.match(/^    function closed\(\) \{\n[\s\S]*?^    \}/m);
assert.ok(close, 'the stage close callback still exists');
assert.match(view, /connect\(fn\) \{ send = fn; \}, closed, onFrame/, 'the page exports the callback');
assert.match(read('panel.js'), /function stageClosed\(\).*window\.OVStage\.closed\(\)/, 'the panel calls the exported callback');

function fixture(leaving = null) {
    const pending = new Map([['example-1', 'key'], ['example-2', 'button']]);
    const pressAt = new Map([['k:example', 'example-1'], ['b:example', 'example-2']]);
    // The neighbouring button-state cleanup may run in the same callback; use only inert local stand-ins.
    const closed = new Function('pending', 'pressAt', 'leaving', 'btnPending', 'syncButtons', close[0] + '\nreturn closed;')
        (pending, pressAt, leaving, new Map(), () => {});
    return { pending, pressAt, closed };
}

test('closing the stage forgets its pending answers and press ids', () => {
    const leaving = { id: 'example-leave' };
    const { pending, pressAt, closed } = fixture(leaving);
    assert.equal(pressAt.size, 2, 'both kinds of press id are present');
    closed();
    assert.equal(pending.size, 0);
    assert.equal(pressAt.size, 0, 'neither old press id survives the close');
    assert.equal(leaving.lost, true, 'the existing leave marker still records the close');
    closed();
    assert.equal(pressAt.size, 0, 'closing again is harmless');
});

test('closing with no leave still clears the press ids, including on a later close', () => {
    const { pending, pressAt, closed } = fixture();
    closed();
    assert.equal(pending.size, 0);
    assert.equal(pressAt.size, 0);
    pressAt.set('k:another-example', 'example-3');
    pending.set('example-3', 'key');
    assert.equal(pressAt.size, 1, 'ordinary new bookkeeping is not disabled');
    closed();
    assert.equal(pending.size, 0);
    assert.equal(pressAt.size, 0);
});
