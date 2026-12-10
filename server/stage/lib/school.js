'use strict';
/**
 * A school of fish (require('stage/school'), 12-10, Maticus's write-up: "fish schooling"): each one steers by its
 * neighbours (keep apart, stay together, swim the same way), turns back from the area's edges and flees anything to
 * avoid. Plain objects { x, y, vx?, vy? }; flip follows the way it swims. No randomness: the same school swims the
 * same way.
 *
 *   school.step(fish, dt, { speed: 0.12, sight: 0.12, apart: 0.04, avoid: [{ x, y, r }], area: { left, top, right, bottom } })
 */
const AREA = { left: 0.03, top: 0.06, right: 0.97, bottom: 0.94 };

function step(list, dt, o = {}) {
    const fish = Array.isArray(list) ? list : [];
    const speed = Number(o.speed) > 0 ? Number(o.speed) : 0.12;
    const sight = Number(o.sight) > 0 ? Number(o.sight) : 0.12;
    const apart = Number(o.apart) > 0 ? Number(o.apart) : 0.04;
    const area = o.area || AREA;
    const avoid = Array.isArray(o.avoid) ? o.avoid : [];
    const edge = Math.min(0.12, Math.max(0.03, sight * 0.8));
    for (const f of fish) {
        if (!Number.isFinite(f.vx) || !Number.isFinite(f.vy)) { f.vx = (f.x < 0.5 ? 1 : -1) * speed * 0.7; f.vy = 0; }
    }
    const next = fish.map((f) => {
        let cx = 0; let cy = 0; let ax = 0; let ay = 0; let sx = 0; let sy = 0; let n = 0;
        for (const g of fish) {
            if (g === f) continue;
            const dx = g.x - f.x; const dy = g.y - f.y;
            const d = Math.hypot(dx, dy);
            if (d > sight) continue;
            n += 1; cx += g.x; cy += g.y; ax += g.vx; ay += g.vy;
            if (d < apart && d > 1e-6) { sx -= (dx / d) * (apart - d) / apart; sy -= (dy / d) * (apart - d) / apart; }
        }
        let fx = 0; let fy = 0;
        if (n) {
            fx += ((cx / n) - f.x) * 1.2 + ((ax / n) - f.vx) * 1.5;
            fy += ((cy / n) - f.y) * 1.2 + ((ay / n) - f.vy) * 1.5;
        }
        fx += sx * 6; fy += sy * 6;
        for (const a of avoid) {
            const r = (Number(a.r) || 0.1) * 1.5;
            const dx = f.x - a.x; const dy = f.y - a.y; const d = Math.hypot(dx, dy);
            if (d < r && d > 1e-6) { fx += (dx / d) * (r - d) / r * 8; fy += (dy / d) * (r - d) / r * 8; }
        }
        if (f.x < area.left + edge) fx += (area.left + edge - f.x) * 12;
        if (f.x > area.right - edge) fx -= (f.x - (area.right - edge)) * 12;
        if (f.y < area.top + edge) fy += (area.top + edge - f.y) * 12;
        if (f.y > area.bottom - edge) fy -= (f.y - (area.bottom - edge)) * 12;
        let vx = f.vx + fx * dt; let vy = f.vy + fy * dt;
        const v = Math.hypot(vx, vy);
        const lo = speed * 0.5;
        if (v > speed) { vx = (vx / v) * speed; vy = (vy / v) * speed; } else if (v < lo && v > 1e-6) { vx = (vx / v) * lo; vy = (vy / v) * lo; }
        return { vx, vy };
    });
    fish.forEach((f, i) => {
        f.vx = next[i].vx; f.vy = next[i].vy;
        f.x = Math.max(area.left, Math.min(area.right, f.x + f.vx * dt));
        f.y = Math.max(area.top, Math.min(area.bottom, f.y + f.vy * dt));
        if (Math.abs(f.vx) > 1e-4) f.flip = f.vx < 0;
    });
    return fish;
}

module.exports = { step, AREA };
