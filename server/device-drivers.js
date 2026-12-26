'use strict';
/**
 * What a connected device's drivers are doing, from its latest `status` frame (plan 265: pairing is not driver
 * installation). OpenVibe Link reports each plugin as { name, driver?, version?, state } with state starting, ready,
 * faulted, down (exited, restarting) or stopped, and its faults as { code, driver?, message? }. A paired device
 * with no driver running is a robot that cannot move yet, and its owner should read that, not just "Online".
 *
 *   driverReport(status)   → null when the device never listed its drivers (the phone, the LOOI app, a status not
 *                            yet sent: nothing is claimed), else { drivers: [{ name, driver, version, state, words }],
 *                            faults: [{ driver, code, message }], ready, running, practice }
 *
 * Every string is cut short. A fault's message is the device's own text and could quote a WHIP URL or a key (they never
 * leave Bot after their one showing): any URL and any long key-like run is hidden before it is cut.
 */
const MAX_DRIVERS = 16;
const MAX_FAULTS = 8;
const cut = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
// Both patterns run in linear time on the device's text, however long: a link is hidden as its whole word, matched only
// from a word's start (the old scheme pattern retried from every letter of a long run, seconds per read on one frame).
const hide = (v) => (typeof v === 'string' ? v.replace(/(?<!\S)\S*:\/\/\S*/g, '[link]').replace(/[A-Za-z0-9_\-+/=.]{24,}/g, '[hidden]') : v);
const WORDS = { ready: 'Ready', up: 'Ready', starting: 'Starting', faulted: 'Has a fault', down: 'Stopped, restarting', stopped: 'Stopped' };
const RUNNING = new Set(['ready', 'up', 'starting', 'faulted']);

function driverReport(status) {
    if (!status || typeof status !== 'object' || !Array.isArray(status.drivers)) return null;
    const drivers = status.drivers.slice(0, MAX_DRIVERS).map((d) => {
        const o = typeof d === 'string' ? { name: d } : d && typeof d === 'object' ? d : null;
        const name = o && (cut(o.name, 40) || cut(o.driver, 40));
        if (!name) return null;
        const state = cut(o.state, 20);
        return { name, driver: cut(o.driver, 40), version: cut(o.version, 40), state, words: state ? WORDS[state] || state : 'Listed' };
    }).filter(Boolean);
    const faults = (Array.isArray(status.faults) ? status.faults : []).slice(0, MAX_FAULTS)
        .filter((f) => f && typeof f === 'object' && (cut(hide(f.code), 60) || cut(hide(f.message), 160)))
        .map((f) => ({ driver: cut(f.driver, 40), code: cut(hide(f.code), 60), message: cut(hide(f.message), 160) }));
    return {
        drivers, faults,
        ready: drivers.some((d) => d.state === 'ready' || d.state === 'up'),
        // A name with no state is an older device's list: it says the driver is there, not that it stopped.
        running: drivers.some((d) => !d.state || RUNNING.has(d.state)),
        // Only the Link's bundled no-hardware driver (the installer's default): it answers, but nothing moves.
        practice: drivers.length > 0 && drivers.every((d) => d.name === 'dryrun' || d.driver === 'dryrun'),
    };
}

module.exports = { driverReport };
