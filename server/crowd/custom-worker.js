'use strict';
/**
 * The worker thread that runs people's own crowd mixers (plan §H2 stage 3; server/crowd/custom.js). Each mixer's code
 * runs in QuickJS compiled to WebAssembly (quickjs-emscripten, as Space's functions do), one runtime per mixer kept while
 * it is in use, so a slow or hostile mixer never holds Bot's event loop and never reaches anything: it has no network,
 * no files, no clock but the `now` it is given, and no Bot object. It gets plain data and returns plain data.
 *
 *   main → worker  { type: 'load', id, key, code, limits: { memory, loadMs } }      → { type: 'loaded', id, ok, error }
 *   main → worker  { type: 'mix', id, key, input, limits: { callMs } }              → { type: 'mixed', id, out, error }
 *   main → worker  { type: 'drop', key }
 *
 * The code defines `function mix(inputs, config, state)` (or module.exports = mix / { mix }); `input` is
 * { inputs, config, state, now } and the answer is { out, state }: whatever mix returned, and the state object it may
 * have changed (kept between calls by the main thread, 16 KB at most).
 */
const { parentPort } = require('worker_threads');

let quickjs = null;
const engine = async () => (quickjs ||= await require('quickjs-emscripten').getQuickJS());
const loaded = new Map();   // key → { runtime, vm, deadline: { at } }
// The WebAssembly starts now, not on the first mixer: the first load must not wait for it.
engine().catch(() => {});

const PRELUDE = String.raw`
globalThis.module = { exports: {} };
globalThis.exports = globalThis.module.exports;
globalThis.console = { log() {}, info() {}, warn() {}, error() {} };
`;
const CALL = String.raw`(() => {
  const m = globalThis.module.exports;
  const fn = typeof mix === 'function' ? mix : typeof m === 'function' ? m : m && typeof m.mix === 'function' ? m.mix : null;
  if (!fn) throw new Error('it must define mix(inputs, config, state)');
  const input = JSON.parse(globalThis.__input);
  const state = input.state && typeof input.state === 'object' ? input.state : {};
  globalThis.now = input.now;
  const out = fn(input.inputs, input.config, state);
  return JSON.stringify({ out: out === undefined ? null : out, state });
})()`;

function errText(e) {
    if (!e) return 'unknown error';
    if (typeof e === 'string') return e.slice(0, 300);
    const at = /mixer\.js:(\d+)/.exec(String(e.stack || ''));
    return `${e.name ? `${e.name}: ` : ''}${e.message || JSON.stringify(e)}${at ? ` (line ${at[1]})` : ''}`.slice(0, 300);
}

/** Our own refusals read as plain sentences; the code's own errors keep their name (TypeError: …). */
const own = (err) => (err instanceof Error ? String(err.message).slice(0, 300) : errText(err));

function drop(key) {
    const m = loaded.get(key);
    if (!m) return;
    loaded.delete(key);
    try { m.vm.dispose(); } catch { /* gone */ }
    try { m.runtime.dispose(); } catch { /* gone */ }
}

async function load({ key, code, limits }) {
    drop(key);
    const Q = await engine();
    const runtime = Q.newRuntime();
    runtime.setMemoryLimit(limits.memory);
    runtime.setMaxStackSize(256 * 1024);
    const deadline = { at: Date.now() + limits.loadMs };
    runtime.setInterruptHandler(() => Date.now() > deadline.at);
    const vm = runtime.newContext();
    const m = { runtime, vm, deadline };
    try {
        vm.unwrapResult(vm.evalCode(PRELUDE, 'prelude.js')).dispose();
        const r = vm.evalCode(String(code), 'mixer.js', { type: 'global' });
        if (r.error) {
            const e = vm.dump(r.error); r.error.dispose();
            throw new Error(Date.now() > deadline.at ? 'it took too long to load' : `it did not load: ${errText(e)}`);
        }
        r.value.dispose();
        const has = vm.evalCode(`typeof mix === 'function' || typeof module.exports === 'function' || !!(module.exports && typeof module.exports.mix === 'function')`);
        const ok = vm.unwrapResult(has).consume((h) => vm.dump(h));
        if (!ok) throw new Error('it must define mix(inputs, config, state)');
    } catch (err) {
        try { vm.dispose(); } catch { /* */ }
        try { runtime.dispose(); } catch { /* */ }
        throw err;
    }
    loaded.set(key, m);
}

function call({ key, input, limits }) {
    const m = loaded.get(key);
    if (!m) throw new Error('not loaded');
    const { vm } = m;
    m.deadline.at = Date.now() + limits.callMs;
    vm.newString(JSON.stringify(input)).consume((h) => vm.setProp(vm.global, '__input', h));
    const r = vm.evalCode(CALL, 'call.js');
    if (r.error) {
        const e = vm.dump(r.error); r.error.dispose();
        if (Date.now() > m.deadline.at) {
            // A mixer that ran out of time may have left its runtime mid-way: it is loaded again before its next call.
            drop(key);
            throw new Error(`it took longer than ${limits.callMs} ms`);
        }
        throw new Error(errText(e));
    }
    const text = r.value.consume((h) => vm.dump(h));
    return JSON.parse(text);
}

parentPort.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'drop') { drop(msg.key); return; }
    if (msg.type === 'load') {
        try { await load(msg); parentPort.postMessage({ type: 'loaded', id: msg.id, ok: true }); }
        catch (err) { parentPort.postMessage({ type: 'loaded', id: msg.id, ok: false, error: own(err) }); }
        return;
    }
    if (msg.type === 'mix') {
        try { parentPort.postMessage({ type: 'mixed', id: msg.id, ...call(msg) }); }
        catch (err) { parentPort.postMessage({ type: 'mixed', id: msg.id, error: own(err) }); }
    }
});
