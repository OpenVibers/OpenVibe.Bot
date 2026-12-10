'use strict';
/**
 * A hunter (require('stage/hunt'), 12-10, Maticus's write-up: "predator AI"; the tank's octopus): it picks the nearest
 * prey it can see, swims at it, catches what it reaches and then rests; with nothing in sight it wanders to a point
 * chosen with the game's own random (ctx.random), so the same seed hunts the same way.
 *
 *   const caught = hunt.step(octopus, shrimp, dt, { speed: 0.15, sight: 0.35, reach: 0.04, rest: 2, random: ctx.random })
 *   → the prey caught this step (the game removes it, or hurts it), or null. The hunter keeps its own state on itself
 *     (target, rest, wander); prey are { x, y } with an id.
 */
function step(h, prey, dt, o = {}) {
    if (!h) return null;
    const speed = Number(o.speed) > 0 ? Number(o.speed) : 0.15;
    const sight = Number(o.sight) > 0 ? Number(o.sight) : 0.35;
    const reach = Number(o.reach) > 0 ? Number(o.reach) : 0.04;
    const rest = Number(o.rest) >= 0 ? Number(o.rest) : 2;
    if (h.rest > 0) { h.rest = Math.max(0, h.rest - dt); return null; }
    const list = Array.isArray(prey) ? prey : [];
    let best = null; let bestD = Infinity;
    for (const p of list) {
        if (!p || p.safe) continue;
        const d = Math.hypot(p.x - h.x, p.y - h.y);
        if (d <= sight && d < bestD) { best = p; bestD = d; }
    }
    let tx; let ty; let v = speed;
    if (best) {
        h.target = best.id == null ? null : best.id;
        tx = best.x; ty = best.y;
    } else {
        h.target = null;
        if (!h.wander || Math.hypot(h.wander.x - h.x, h.wander.y - h.y) < 0.02) {
            const r = typeof o.random === 'function' ? o.random : null;
            h.wander = r ? { x: 0.1 + r() * 0.8, y: 0.15 + r() * 0.7 } : { x: h.x, y: h.y };
        }
        tx = h.wander.x; ty = h.wander.y; v = speed * 0.5;
    }
    const dx = tx - h.x; const dy = ty - h.y; const d = Math.hypot(dx, dy);
    const s = v * dt;
    if (d <= s || d < 1e-6) { h.x = tx; h.y = ty; } else { h.x += (dx / d) * s; h.y += (dy / d) * s; }
    if (Math.abs(dx) > 1e-4) h.flip = dx < 0;
    if (best && Math.hypot(best.x - h.x, best.y - h.y) <= reach) { h.rest = rest; h.target = null; return best; }
    return null;
}

module.exports = { step };
