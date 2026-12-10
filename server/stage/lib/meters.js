'use strict';
/**
 * Meters for a game's players (require('stage/meters'), 12-10, Maticus's air and poop): each player's bars kept in the
 * world, each changing by its rate a second and held to 0..1, drawn by the Stage as players[id].meters (labelled bars
 * in that player's corner; an alert pulses one). Plain data in the world, so a snapshot keeps them.
 *
 *   const meters = require('stage/meters');
 *   const AIR = { key: 'air', label: 'Air', color: '#5fb8e0', start: 1, rate: -0.03, alertBelow: 0.2 };
 *   const POOP = { key: 'poop', label: 'Poop', color: '#b07a3c', start: 0, rate: 0, alertAbove: 0.8 };
 *   join:   meters.add(world, player.id, [AIR, POOP])
 *   tick:   meters.tick(world, dt)                       every rate applied
 *   input:  meters.change(world, id, 'poop', 0.1)        → the new value
 *           meters.get(world, id, 'air') · meters.set(world, id, 'air', 1) · meters.rate(world, id, 'air', 0.2)
 *           meters.empty(world, id, 'air') (at 0) · meters.full(world, id, 'poop') (at 1)
 *   leave:  meters.remove(world, id)
 *   view:   players: { [id]: { meters: meters.of(world, id) } }   → [{ key, label, v, color, alert }]
 */
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const all = (world) => (world.__meters ||= {});
const mine = (world, id) => all(world)[id] || null;

/** Give a player their meters (again after a rejoin: values already there are kept). */
function add(world, id, defs) {
    const by = (all(world)[id] ||= {});
    for (const d of Array.isArray(defs) ? defs.slice(0, 4) : []) {
        if (!d || typeof d.key !== 'string') continue;
        const had = by[d.key];
        by[d.key] = {
            v: had ? had.v : clamp01(d.start == null ? 1 : d.start),
            rate: Number(d.rate) || 0,
            label: String(d.label || d.key).slice(0, 24),
            ...(typeof d.color === 'string' ? { color: d.color } : {}),
            ...(Number.isFinite(d.alertBelow) ? { alertBelow: d.alertBelow } : {}),
            ...(Number.isFinite(d.alertAbove) ? { alertAbove: d.alertAbove } : {}),
        };
    }
    return by;
}
/** Every player's meters move by their rate for dt seconds. */
function tick(world, dt) {
    for (const by of Object.values(all(world))) {
        for (const m of Object.values(by)) if (m.rate) m.v = clamp01(m.v + m.rate * dt);
    }
}
const get = (world, id, key) => { const m = mine(world, id); return m && m[key] ? m[key].v : 0; };
function set(world, id, key, v) { const m = mine(world, id); if (!m || !m[key]) return 0; m[key].v = clamp01(v); return m[key].v; }
const change = (world, id, key, by) => set(world, id, key, get(world, id, key) + (Number(by) || 0));
function rate(world, id, key, r) { const m = mine(world, id); if (m && m[key]) m[key].rate = Number(r) || 0; }
const empty = (world, id, key) => { const m = mine(world, id); return !!(m && m[key]) && m[key].v <= 0; };
const full = (world, id, key) => { const m = mine(world, id); return !!(m && m[key]) && m[key].v >= 1; };
function remove(world, id) { delete all(world)[id]; }
/** A player's meters as the Stage draws them (players[id].meters). */
function of(world, id) {
    const by = mine(world, id);
    if (!by) return [];
    return Object.entries(by).map(([key, m]) => {
        const v = Math.round(m.v * 1000) / 1000;
        const alert = (m.alertBelow != null && v < m.alertBelow) || (m.alertAbove != null && v > m.alertAbove);
        return { key, label: m.label, v, ...(m.color ? { color: m.color } : {}), ...(alert ? { alert: true } : {}) };
    });
}

module.exports = { add, tick, get, set, change, rate, empty, full, remove, of };
