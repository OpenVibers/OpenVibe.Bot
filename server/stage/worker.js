'use strict';
/**
 * The worker thread that runs stage games (server/stage/games.js; design ~/openvibe/research-2026-12-03/stage.md). Each
 * game's code runs in QuickJS compiled to WebAssembly (quickjs-emscripten, as crowd mixers and Space's functions do),
 * one runtime per game kept while it is in use, so a slow or hostile game never holds Bot's event loop and never reaches
 * anything: no network, no files, no clock but the `now` it is given, no Bot object. Its world lives inside its own
 * runtime between calls; only plain data crosses.
 *
 *   main → worker  { type: 'load', id, key, code, world, limits }  → { type: 'loaded', id, ok, meta, error }
 *                  world: a snapshot to carry on from, or null for init()
 *   main → worker  { type: 'step', id, key, input, limits }         → { type: 'stepped', id, view, replies, errors, saves, world }
 *                  input { dt, now, seed, calls: [{ ref, fn, player, args, save, input, action }], saves: bool, world: bool }
 *   main → worker  { type: 'drop', key }
 *
 * The code is CommonJS: `module.exports = { meta, init, join, leave, input, owner, tick, view, saves }` (every handler but
 * view optional). A handler that throws answers its own call with the error and the step goes on; only view() failing
 * fails the step. require('stage/kit') hands it the kit (kit.js: movement, edges, timers, events, keys, boards), and
 * stage/meters, stage/school and stage/hunt (lib/) the parts for a living tank, each loaded into its runtime the first
 * time it asks. People's own modules (@owner/name@N) are resolved when the game starts (games.js) and handed in as
 * `modules`/`aliases` on the load message; they load into the same runtime under the same limits. Nothing else can be
 * required.
 */
const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');

// The kit's own source, run inside each game's runtime as a module (no Node in there).
// The modules a game may require (12-10, Maticus's write-up: "a game may import shared parts"): the kit, and parts for
// a living tank (meters, a school of fish, a hunter). Each loads into the game's runtime the first time it asks; a
// name may carry its major version (stage/school@1).
const MODULES = { 'stage/kit': 'kit.js', 'stage/meters': 'lib/meters.js', 'stage/school': 'lib/school.js', 'stage/hunt': 'lib/hunt.js' };
const KIT = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');

let quickjs = null;
const engine = async () => (quickjs ||= await require('quickjs-emscripten').getQuickJS());
const loaded = new Map();   // key → { runtime, vm, deadline: { at } }
// The WebAssembly starts now, not on the first game: the first load must not wait for it.
engine().catch(() => {});

const PRELUDE = String.raw`
globalThis.module = { exports: {} };
globalThis.exports = globalThis.module.exports;
globalThis.console = { log() {}, info() {}, warn() {}, error() {} };
globalThis.require = (asked) => {
  const raw = String(asked);
  let name = raw.replace(/@1$/, '');
  if (!globalThis.__mods[name] && globalThis.__aliases && globalThis.__aliases[raw]) name = globalThis.__aliases[raw];
  const load = globalThis.__mods[name];
  if (!load) {
    if (raw.startsWith('@')) {
      const m = /^(.*)@([1-9]\d*)$/.exec(raw);
      throw new Error('module ' + (m ? m[1] : raw) + ' not found' + (m ? ' (version ' + m[2] + ')' : ''));
    }
    throw new Error('a game can require ' + Object.keys(globalThis.__mods).filter((k) => !k.startsWith('@')).join(', ') + ' (not ' + raw + ')');
  }
  if (!globalThis.__got) globalThis.__got = {};
  if (!globalThis.__got[name]) {
    const m = { exports: {} }; load(m, m.exports);
    const out = m.exports;
    globalThis.__got[name] = out && (typeof out === 'object' || typeof out === 'function') ? Object.freeze(out) : out;
  }
  return globalThis.__got[name];
};
`;

/** The built-in and resolved people's modules, put into a fresh runtime as functions a game requires by name. */
function moduleLoad(modules = null, aliases = null) {
    const parts = ['globalThis.__mods = {};', `globalThis.__aliases = ${JSON.stringify(aliases || {})};`];
    for (const [name, file] of Object.entries(MODULES)) {
        parts.push(`globalThis.__mods[${JSON.stringify(name)}] = function (module, exports) {\n${file === 'kit.js' ? KIT : fs.readFileSync(path.join(__dirname, file), 'utf8')}\n};`);
    }
    for (const [name, code] of Object.entries(modules || {})) {
        if (!/^@[a-z0-9_.-]{1,40}\/[a-z0-9-]{2,40}@[1-9]\d*$/.test(name)) continue;
        parts.push(`globalThis.__mods[${JSON.stringify(name)}] = function (module, exports) {\n${String(code)}\n};`);
    }
    return parts.join('\n');
}
// The game's world and its random numbers live here, between calls. random() is a small seeded generator (mulberry32):
// the same seed and calls give the same world, and Math.random is that generator too.
const BOOT = String.raw`(() => {
  const g = globalThis.module.exports;
  if (!g || typeof g !== 'object') throw new Error('a game sets module.exports = { meta, init, tick, view, … }');
  if (typeof g.view !== 'function') throw new Error('a game needs view(world)');
  let s = 1;
  globalThis.__seed = (n) => { s = (n >>> 0) || 1; };
  globalThis.__random = () => { s |= 0; s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Math.random = globalThis.__random;
  globalThis.__game = g;
  const meta = g.meta && typeof g.meta === 'object' ? g.meta : {};
  return JSON.stringify(meta);
})()`;
const START = String.raw`(() => {
  const g = globalThis.__game;
  const w = JSON.parse(globalThis.__input);
  globalThis.__world = w && typeof w === 'object' ? w : {};
  if (!w && typeof g.init === 'function') {
    const robot = Object.freeze({ online: false, latency_ms: null, battery: null, battery_percent: null, ready: null, sensors: Object.freeze({}), drive: Object.freeze({ x: 0, y: 0, left: 0, right: 0, at: null }), head: Object.freeze({ value: 0, at: null }) });
    g.init(globalThis.__world, { now: 0, random: globalThis.__random, robot });
  }
  return 'ok';
})()`;
const STEP = String.raw`(() => {
  const g = globalThis.__game;
  const input = JSON.parse(globalThis.__input);
  globalThis.__seed(input.seed);
  globalThis.now = input.now;
  const world = globalThis.__world;
  const freeze = (v) => { if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) freeze(v[k]); } return v; };
  const robot = input.robot || { online: false, latency_ms: null, battery: null, battery_percent: null, ready: null, sensors: {}, drive: { x: 0, y: 0, left: 0, right: 0, at: null }, head: { value: 0, at: null } };
  const ctx = { now: input.now, random: globalThis.__random, settings: input.settings || {}, options: input.options || {}, robot: freeze(robot) };
  const replies = [];
  const errors = [];
  // The game's line that threw (12-10, dev mode: "an error console with the line that threw").
  const where = (e) => { const m = /game\.js:(\d+)/.exec(String((e && e.stack) || '')); return m ? ' (line ' + m[1] + ')' : ''; };
  for (const c of input.calls) {
    const fn = g[c.fn];
    if (typeof fn !== 'function') { if (c.ref != null) replies.push({ ref: c.ref, ok: c.fn === 'leave' }); continue; }
    try {
      let out;
      if (c.fn === 'join') out = fn(world, c.player, c.args || {}, c.save || null, ctx);
      else if (c.fn === 'leave') out = fn(world, c.player, ctx);
      else if (c.fn === 'input') out = fn(world, c.player, c.input || {}, ctx);
      else if (c.fn === 'owner') out = fn(world, c.action, c.args || {}, ctx);
      else if (c.fn === 'init') { for (const k of Object.keys(world)) delete world[k]; out = fn(world, ctx); }
      // A string is a refusal in words ("The tank is full"); anything else is fine.
      if (c.ref != null) replies.push(typeof out === 'string' ? { ref: c.ref, ok: false, error: out.slice(0, 160) } : { ref: c.ref, ok: true });
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 200) + where(e);
      errors.push(c.fn + ': ' + msg);
      if (c.ref != null) replies.push({ ref: c.ref, ok: false, error: 'the game failed: ' + msg });
    }
  }
  if (typeof g.tick === 'function' && input.dt > 0) {
    try { g.tick(world, input.dt, ctx); } catch (e) { errors.push('tick: ' + String((e && e.message) || e).slice(0, 200) + where(e)); }
  }
  const view = g.view(world, ctx);
  let saves = null;
  if (input.saves && typeof g.saves === 'function') {
    try { saves = g.saves(world, ctx); } catch (e) { errors.push('saves: ' + String((e && e.message) || e).slice(0, 200) + where(e)); }
  }
  return JSON.stringify({ view: view === undefined ? null : view, replies, errors, saves, world: input.world ? world : undefined });
})()`;

function errText(e) {
    if (!e) return 'unknown error';
    if (typeof e === 'string') return e.slice(0, 300);
    const at = /game\.js:(\d+)/.exec(String(e.stack || ''));
    return `${e.name ? `${e.name}: ` : ''}${e.message || JSON.stringify(e)}${at ? ` (line ${at[1]})` : ''}`.slice(0, 300);
}
const own = (err) => (err instanceof Error ? String(err.message).slice(0, 300) : errText(err));

function drop(key) {
    const m = loaded.get(key);
    if (!m) return;
    loaded.delete(key);
    try { m.vm.dispose(); } catch { /* gone */ }
    try { m.runtime.dispose(); } catch { /* gone */ }
}

function evalIn(m, code, name, ms) {
    const { vm } = m;
    m.deadline.at = Date.now() + ms;
    const r = vm.evalCode(code, name);
    if (r.error) {
        const e = vm.dump(r.error); r.error.dispose();
        if (Date.now() > m.deadline.at) { const err = new Error(`it took longer than ${ms} ms`); err.late = true; throw err; }
        throw new Error(errText(e));
    }
    return r.value.consume((h) => vm.dump(h));
}

async function load({ key, code, world, limits, modules = null, aliases = null }) {
    drop(key);
    const Q = await engine();
    const runtime = Q.newRuntime();
    runtime.setMemoryLimit(limits.memory);
    runtime.setMaxStackSize(256 * 1024);
    const deadline = { at: Date.now() + limits.loadMs };
    runtime.setInterruptHandler(() => Date.now() > deadline.at);
    const vm = runtime.newContext();
    const m = { runtime, vm, deadline };
    let meta;
    try {
        vm.unwrapResult(vm.evalCode(PRELUDE, 'prelude.js')).dispose();
        vm.unwrapResult(vm.evalCode(moduleLoad(modules, aliases), 'modules.js')).dispose();
        deadline.at = Date.now() + limits.loadMs;
        const r = vm.evalCode(String(code), 'game.js', { type: 'global' });
        if (r.error) {
            const e = vm.dump(r.error); r.error.dispose();
            throw new Error(Date.now() > deadline.at ? 'it took too long to load' : `it did not load: ${errText(e)}`);
        }
        r.value.dispose();
        meta = JSON.parse(evalIn(m, BOOT, 'boot.js', limits.loadMs));
        vm.newString(JSON.stringify(world === undefined ? null : world)).consume((h) => vm.setProp(vm.global, '__input', h));
        evalIn(m, START, 'start.js', limits.loadMs);
    } catch (err) {
        try { vm.dispose(); } catch { /* */ }
        try { runtime.dispose(); } catch { /* */ }
        throw err;
    }
    loaded.set(key, m);
    return meta;
}

function step({ key, input, limits }) {
    const m = loaded.get(key);
    if (!m) throw new Error('not loaded');
    m.vm.newString(JSON.stringify(input)).consume((h) => m.vm.setProp(m.vm.global, '__input', h));
    try {
        return JSON.parse(evalIn(m, STEP, 'step.js', limits.callMs));
    } catch (err) {
        // A game that ran out of time may have left its runtime mid-way: it is loaded again (from its last snapshot).
        if (err.late) drop(key);
        throw err;
    }
}

parentPort.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'drop') { drop(msg.key); return; }
    if (msg.type === 'load') {
        try { const meta = await load(msg); parentPort.postMessage({ type: 'loaded', id: msg.id, ok: true, meta }); }
        catch (err) { parentPort.postMessage({ type: 'loaded', id: msg.id, ok: false, error: own(err) }); }
        return;
    }
    if (msg.type === 'step') {
        try { parentPort.postMessage({ type: 'stepped', id: msg.id, ...step(msg) }); }
        catch (err) { parentPort.postMessage({ type: 'stepped', id: msg.id, error: own(err), dropped: !loaded.has(msg.key) }); }
    }
});
