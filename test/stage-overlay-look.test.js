'use strict';
// How strongly the stage draws over a stream, each viewer's own choice per robot (12-12, plan 10j; the owner on Maticus's
// cockpit: "configurability and customization"): Overlay full, faint (the stream shows through) or off (only the chips,
// and presses reach the video). Kept in the browser per robot; only over a stream; on the bar and in a phone's sheet.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
const start = src.indexOf("    const OVERLAY_LOOKS = [['full', 'Overlay: full'], ['faint', 'Overlay: faint'], ['off', 'Overlay: off']];");
const end = src.indexOf('    function applyLook()');
assert.ok(start > 0 && end > start, 'the setting sits before applyLook');

const store = new Map();
const ctx = {
    doc: { querySelector: () => ({ dataset: { robotId: 'rob_1' } }) },
    win: { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) } },
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}\nthis.read = () => { readLook(); return look; };`, ctx);
assert.strictEqual(ctx.read(), 'full', 'full until a viewer chooses');
store.set('ov-stage-look:rob_1', 'faint');
assert.strictEqual(ctx.read(), 'faint', 'kept per robot in this browser');
store.set('ov-stage-look:rob_1', '<script>');
assert.strictEqual(ctx.read(), 'full', 'anything else is full');
ctx.win.localStorage.getItem = () => { throw new Error('refused'); };
assert.strictEqual(ctx.read(), 'full', 'storage refused: full');

// Off hands presses back to the video; the chip cycles and keeps the choice; the bar and a phone's sheet carry it.
assert.match(src, /const want = !\(overlayMode && look === 'off'\) && !!\(frame && frame\.game/);
assert.match(src, /look = OVERLAY_LOOKS\[\(i \+ 1\) % OVERLAY_LOOKS\.length\]\[0\];\n\s+try \{ win\.localStorage\.setItem\(lookKey\(\), look\); \}/);
assert.match(src, /if \(overlayMode && !\(playing && narrowNow\)\) bar\.append\(lookChip\(\)\);/);
assert.match(src, /if \(overlayMode\) foot\.append\(lookChip\(\)\);/);
assert.match(src, /if \(overlayMode\) \{ readLook\(\); layer\.dataset\.look = look; \}/);
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
assert.match(css, /\.stage-layer\.is-overlay\[data-look="faint"\] \.stage-canvas, \.stage-layer\.is-overlay\[data-look="faint"\] \.stage-elements \{ opacity: \.4; \}/);
assert.match(css, /\.stage-layer\.is-overlay\[data-look="off"\] \.stage-canvas, \.stage-layer\.is-overlay\[data-look="off"\] \.stage-elements \{ opacity: 0; visibility: hidden; \}/);
console.log('stage overlay look: all checks passed');
