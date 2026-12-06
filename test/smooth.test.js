'use strict';
// Live readings that do not jump (2026-12-05, the owner: "someone will hit the motor and then suddenly it voltage spikes
// and it's like 20% battery … latency, same thing"): openvibe-shared/live-value (was server/smooth.js until 12-05).
const assert = require('assert');
const { createSmoother, createLatency, batterySmoother } = require('openvibe-shared/live-value');

// A battery at 66 % with a motor's sag to 20 % for one reading, then two: the shown level stays in the 60s.
const b = batterySmoother();
let t = 0;
const feed = (v) => { t += 2000; return b.push(v, t); };
for (let i = 0; i < 8; i++) feed(0.66);
assert.ok(Math.abs(feed(0.2) - 0.66) < 0.01, 'one sag reading is a spike: ignored');
assert.ok(Math.abs(feed(0.21) - 0.66) < 0.01, 'two in a row are still spikes against the window');
const after = feed(0.66);
assert.ok(after > 0.64, `back to normal (${after})`);

// A real, slow drain is followed, at most 3 points a minute.
const d = batterySmoother();
let v = 0.9; let shown = 0; t = 0;
for (let i = 0; i < 60; i++) { v -= 0.002; t += 2000; shown = d.push(v, t); }   // 12 points over 2 minutes
assert.ok(shown < 0.9 && shown > 0.75, `a real drain shows (${shown})`);
const fast = batterySmoother(); t = 0;
fast.push(0.9, 0); fast.push(0.9, 1000); fast.push(0.9, 2000);
const dropped = fast.push(0.5, 62000);   // a minute later, a sudden half
assert.ok(dropped >= 0.86, `a sudden fall is held to 3 points a minute (${dropped})`);

// Nothing reported: null, never 0.
assert.strictEqual(createSmoother().value, null);
assert.strictEqual(batterySmoother().push('nope', 0), null);

// Latency: the rolling median and p95; one 900 ms packet does not become "the latency".
const l = createLatency({ window: 15 });
let out;
for (const ms of [50, 52, 55, 49, 51, 900, 53, 50]) out = l.push(ms);
assert.strictEqual(out.median, 52);   // 51.5, rounded
assert.strictEqual(out.p95, 900);
assert.deepStrictEqual(createLatency().push(undefined), { median: null, p95: null });

console.log('smooth: a battery sag is ignored, a real drain glides (3 points a minute at most), latency is the rolling median with p95: passed');
