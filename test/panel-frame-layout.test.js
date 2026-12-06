'use strict';
// The panel inside Live's frame (a phone's full width, short) is one column, and a stick never leaves its card
// (2026-12-06: the "phone on its side" two-column rule fired in a 360x320 frame; the look pad spilled over Drive).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
const sideways = css.match(/@media \(orientation: landscape\) and \(max-height: 32rem\)([^{]*)\{\s*\.topbar/);
assert.ok(sideways, 'the phone-on-its-side block is there');
assert.match(sideways[1], /min-width:\s*34rem/, 'two columns only with room for them (not in a short 360 px frame)');
const stick = css.match(/\n\.stick \{([^}]*)\}/);
assert.ok(stick && /max-width:\s*100%/.test(stick[1]), 'a stick is never wider than its card');
console.log('panel frame layout: one column in a short phone-wide frame, sticks inside their cards: passed');
