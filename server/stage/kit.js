'use strict';
/**
 * The stage kit for games (the owner, 12-03: "anyone can make completely custom stuff using the same system as Shrimp
 * Quest"): small helpers a game asks for with `const kit = require('stage/kit')`, inside Bot's sandbox (worker.js loads
 * this file's source into each game's QuickJS runtime) and in plain Node (tests). Pure functions on plain objects: no
 * clock, no I/O; randomness only from the ctx.random a game is handed.
 *
 * Coordinates are shares of the play area: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom). dt is in seconds.
 *
 *   clamp, lerp, dist, angle            numbers and points
 *   toward(o, x, y, speed, dt)          move o straight at a point; true once there
 *   steer(o, x, y, { speed, accel, dt, stop })   move o with eased velocity (o.vx, o.vy); true once there
 *   keep(o, box, r) / bounce(o, box, r) / wrap(o, box)   stay inside the play area, bounce off its edges, wrap round
 *   hits(a, b, r), nearest(list, x, y, max)
 *   pick(list, random), chance(p, random), between(lo, hi, random)
 *   id(world, prefix), every(world, key, seconds, dt)
 *   fx(world, type, x, y, more), drain(world)       a game's events (sounds and effects) for its next view
 *   press(world, player, input), held(world, id, key), axis(world, id)   keys (meta.input.keys)
 *   board(list, n)                       rows for view.boards (a leaderboard), highest first
 */
const AREA = Object.freeze({ left: 0, top: 0, right: 1, bottom: 1 });

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, k) => a + (b - a) * k;
/** dist(a, b) for two points, or dist(ax, ay, bx, by). */
function dist(a, b, c, d) {
    if (typeof a === 'object') return Math.hypot(b.x - a.x, b.y - a.y);
    return Math.hypot(c - a, d - b);
}
/** The angle from one point to another, in radians (0 is to the right, down is positive). */
const angle = (ax, ay, bx, by) => Math.atan2(by - ay, bx - ax);

/** Move o straight toward (x, y) at speed (a share of the area a second). → true once it is there. */
function toward(o, x, y, speed, dt) {
    const dx = x - o.x; const dy = y - o.y;
    const d = Math.hypot(dx, dy);
    const step = speed * dt;
    if (d <= step || d < 1e-6) { o.x = x; o.y = y; return true; }
    o.x += (dx / d) * step; o.y += (dy / d) * step;
    if (Math.abs(dx) > 1e-4) o.flip = dx < 0;
    return false;
}

/**
 * Move o toward (x, y) like a swimmer: it speeds up (accel: how quickly it reaches its speed), slows as it nears the
 * point and stops there. Keeps o.vx and o.vy, sets o.flip (facing left) and o.pace (0 to 1: how hard it moves, for its
 * drawing). → true once it is within stop of the point and still.
 */
function steer(o, x, y, { speed = 0.2, accel = 3, dt = 0.1, stop = 0.004 } = {}) {
    const dx = x - o.x; const dy = y - o.y;
    const d = Math.hypot(dx, dy);
    const want = d < stop ? 0 : Math.min(speed, d * 2.5);
    const tx = d > 1e-6 ? (dx / d) * want : 0; const ty = d > 1e-6 ? (dy / d) * want : 0;
    const k = Math.min(1, accel * dt);
    o.vx = lerp(o.vx || 0, tx, k); o.vy = lerp(o.vy || 0, ty, k);
    o.x += o.vx * dt; o.y += o.vy * dt;
    if (Math.abs(o.vx) > speed * 0.05) o.flip = o.vx < 0;
    o.pace = clamp(Math.hypot(o.vx, o.vy) / Math.max(1e-6, speed), 0, 1);
    return d < stop && o.pace < 0.05;
}

/** Keep o (radius r) inside box. → the side it touched: 'left', 'right', 'top', 'bottom' or ''. */
function keep(o, box = AREA, r = 0) {
    let side = '';
    if (o.x < box.left + r) { o.x = box.left + r; side = 'left'; }
    if (o.x > box.right - r) { o.x = box.right - r; side = 'right'; }
    if (o.y < box.top + r) { o.y = box.top + r; side = 'top'; }
    if (o.y > box.bottom - r) { o.y = box.bottom - r; side = 'bottom'; }
    return side;
}
/** Bounce o (with o.vx, o.vy) off box's edges. → true when it bounced. */
function bounce(o, box = AREA, r = 0) {
    const side = keep(o, box, r);
    if (side === 'left' || side === 'right') o.vx = -(o.vx || 0);
    if (side === 'top' || side === 'bottom') o.vy = -(o.vy || 0);
    return !!side;
}
/** Out of one side, in at the other. */
function wrap(o, box = AREA) {
    const w = box.right - box.left; const h = box.bottom - box.top;
    if (o.x < box.left) o.x += w; else if (o.x > box.right) o.x -= w;
    if (o.y < box.top) o.y += h; else if (o.y > box.bottom) o.y -= h;
}
/** Whether a and b are within r of each other (two circles touching: r is their radii added). */
const hits = (a, b, r) => (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y) <= r * r;
/** The item of list nearest (x, y), within max (else null). */
function nearest(list, x, y, max = Infinity) {
    let best = null; let bd = max * max;
    for (const it of list || []) {
        const d = (it.x - x) * (it.x - x) + (it.y - y) * (it.y - y);
        if (d <= bd) { bd = d; best = it; }
    }
    return best;
}

const pick = (list, random) => (list && list.length ? list[Math.floor(random() * list.length) % list.length] : undefined);
const chance = (p, random) => random() < p;
const between = (lo, hi, random) => lo + (hi - lo) * random();

/** A new id for something in the world: 'star1', 'star2' … (kept in world.__ids). */
function id(world, prefix = 'o') {
    world.__ids = (world.__ids || 0) + 1;
    return `${prefix}${world.__ids}`;
}
/** A timer: true once every `seconds` (kept in world.__every[key]). */
function every(world, key, seconds, dt) {
    if (!world.__every) world.__every = {};
    const t = world.__every;
    t[key] = (t[key] || 0) + dt;
    if (t[key] < seconds) return false;
    t[key] -= seconds;
    if (t[key] > seconds) t[key] = 0;
    return true;
}

/** An event for the next view (a sound, an effect: meta.effects says what it looks like). */
function fx(world, type, x = 0.5, y = 0.5, more = {}) {
    if (!world.events) world.events = [];
    world.events.push({ type, x, y, ...more });
    if (world.events.length > 40) world.events.splice(0, world.events.length - 40);
}
/** This view's events, taken out of the world (each is seen once). */
function drain(world) {
    const out = world.events || [];
    world.events = [];
    return out;
}

/** A key going down or up (meta.input.keys): kept per player. → true when input was a key. */
function press(world, player, input) {
    if (!input || input.type !== 'key') return false;
    if (!world.__keys) world.__keys = {};
    if (!world.__keys[player.id]) world.__keys[player.id] = {};
    const k = world.__keys[player.id];
    k[input.key] = input.down !== false;
    return true;
}
const held = (world, playerId, key) => !!(world.__keys && world.__keys[playerId] && world.__keys[playerId][key]);
/** The arrows a player holds as a direction: { x: -1, 0 or 1, y: -1, 0 or 1 }. */
function axis(world, playerId) {
    return { x: (held(world, playerId, 'right') ? 1 : 0) - (held(world, playerId, 'left') ? 1 : 0), y: (held(world, playerId, 'down') ? 1 : 0) - (held(world, playerId, 'up') ? 1 : 0) };
}
/** A leaderboard's rows: [{ name, value, player }] highest first, the top n. list: [{ name, value, player? }]. */
function board(list, n = 10) {
    return (list || []).filter((r) => r && Number.isFinite(r.value)).sort((a, b) => b.value - a.value).slice(0, n)
        .map((r) => ({ name: String(r.name || ''), value: r.value, ...(r.player ? { player: r.player } : {}) }));
}

module.exports = { AREA, clamp, lerp, dist, angle, toward, steer, keep, bounce, wrap, hits, nearest, pick, chance, between, id, every, fx, drain, press, held, axis, board };
