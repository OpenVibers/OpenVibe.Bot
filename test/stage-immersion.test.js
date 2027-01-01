'use strict';
// Immersion over a stream (12-12, plan 10j; the owner on Maticus's MechaLOOI cockpit: "real immersion breaker"): while
// you play and nothing moves, the game's chips and your card fade (and stop taking presses), and the page hears of it (ov-bot-idle) so its own chips can fade too; the next touch, move or key, or a touch on the
// page's side (ov-bot-activity), brings them back. Never while a sheet is open, a tool is armed or for someone not playing.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
const start = src.indexOf('    const IDLE_MS = 3500;');
const end = src.indexOf('    let told = false;');
assert.ok(start > 0 && end > start, 'the idle block sits before tellParent');

const cls = () => { const s = new Set(); return { s, toggle: (c, on) => (on ? s.add(c) : s.delete(c)), contains: (c) => s.has(c) }; };
const timers = [];
const posted = [];
const parent = { postMessage: (m, o) => posted.push([m, o]) };
const ctx = {
    layer: { classList: cls() },
    chrome: { contains: () => false },
    doc: { documentElement: { classList: cls() }, activeElement: null, querySelector: () => ({ dataset: { parentOrigins: 'https://openvibe.live', robotId: 'rob_1' } }) },
    win: { parent, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; } },
    overlayMode: true, playing: true, sheet: null, armed: null,
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}\nthis.wake = wake; this.idle = () => idleNow;`, ctx);
const fire = () => { const t = timers.filter((x) => x.fn).pop(); assert.ok(t, 'a timer is waiting'); const fn = t.fn; t.fn = null; fn(); };

ctx.wake();
assert.strictEqual(timers[timers.length - 1].ms, 3500, 'a few seconds');
fire();
assert.ok(ctx.idle() && ctx.layer.classList.contains('is-idle') && ctx.doc.documentElement.classList.contains('stage-idle'), 'quiet while playing: idle');
assert.strictEqual(JSON.stringify(posted.pop()), JSON.stringify([{ type: 'ov-bot-idle', robot_id: 'rob_1', idle: true }, 'https://openvibe.live']), 'the page hears of it, with the robot (Live drops a message without it)');
ctx.wake();
assert.ok(!ctx.idle() && !ctx.layer.classList.contains('is-idle'), 'a touch brings them back');
assert.strictEqual(JSON.stringify(posted.pop()[0]), JSON.stringify({ type: 'ov-bot-idle', robot_id: 'rob_1', idle: false }));

ctx.sheet = {};
fire();
assert.ok(!ctx.idle(), 'never while a sheet is open');
assert.ok(timers.some((x) => x.fn), 'it looks again later');
ctx.sheet = null; ctx.playing = false;
fire();
assert.ok(!ctx.idle(), 'never for someone not playing (the Play chip stays)');
ctx.playing = true; ctx.armed = {};
fire();
assert.ok(!ctx.idle(), 'never while a tool is armed');
ctx.armed = null;

// On a phone the keys of a game played with nothing else stay up (12-31): the first touch of a faded key would only bring
// it back. A game that also takes taps on its picture, a computer's keys and a phone with no keys drawn fade as before.
let pad = {}, input = { tap: false, aim: false, keys: ['left', 'right', 'a'] };
ctx.inputOf = () => input;
ctx.chrome.querySelector = (sel) => (sel === '.stage-pad' ? pad : null);
let finger = true;
ctx.win.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' && finger });
fire();
assert.ok(!ctx.idle(), 'a phone with its keys drawn keeps them up');
assert.ok(timers.some((x) => x.fn), 'and looks again later');
for (const other of [{ tap: true, aim: false, keys: ['a'] }, { tap: false, aim: true, keys: ['a'] }]) {
    const was = input; input = other;
    fire();
    assert.ok(ctx.idle(), 'a game that also takes the picture fades, its keys with it');
    ctx.wake(); input = was;
}
finger = false;
fire();
assert.ok(ctx.idle() && ctx.layer.classList.contains('is-idle'), 'a computer\'s keys fade with the rest');
ctx.wake();
finger = true; pad = null;
fire();
assert.ok(ctx.idle(), 'a phone with no keys drawn fades as before');
ctx.wake();

// The wiring: activity anywhere in the panel, the page's wake, a re-render while not playing, a toast; the CSS.
assert.match(src, /for \(const ev of \['pointerdown', 'pointermove', 'wheel'\]\) doc\.addEventListener\(ev, wake, \{ passive: true, capture: true \}\);/);
assert.match(src, /if \(d\.type === 'ov-bot-activity'\) wake\(\);/, 'the page\'s pointer wakes it, as it does the panel');
assert.match(src, /function renderChrome\(\) \{\n {8}if \(!chrome\) return;\n {8}if \(!playing\) setIdle\(false\);/);
assert.match(src, /function toast\(text\) \{\n {8}if \(!chrome\) return;\n {8}wake\(\);/);
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
assert.match(css, /\.stage-layer\.is-overlay\.is-idle \.stage-chrome \{ opacity: 0; \}/);
assert.match(css, /\.stage-layer\.is-overlay\.is-idle \.stage-chrome \* \{ pointer-events: none !important; \}/);
assert.doesNotMatch(css, /html\.stage-idle \[data-bot-hit\]/, 'the robot\'s controls keep their own dim (.bot-overlay.is-idle), not a second one');
console.log('stage immersion: all checks passed');
