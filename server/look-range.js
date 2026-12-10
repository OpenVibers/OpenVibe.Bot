'use strict';
/**
 * A robot's look range (12-09; the owner, on the Adeept: "the tilt servo is still jerking over and over as it tries to
 * look into a spot"): the part of its pan and tilt the head can really reach, set by its owner on the robot's page. Bot
 * clamps every pan and tilt command into it, so the device is never sent a spot past the head's mechanical stop (where
 * the servo stalls against the stop and shakes), and the panel's look pad and sliders end there. In the profile's own
 * units (-1..1). Measured on the Adeept the same day: below tilt 0.2 the camera did not move at all.
 *
 *   of(robot)              { pan?: [lo, hi], tilt?: [lo, hi] } from robot.limits.look, or null
 *   clean(look)            the same, validated (each within -1..1, at least 0.1 wide), or null
 *   narrow(profile, look)  a copy of the profile whose pan/tilt ranges (actuators and ptz axes) are cut to the look range
 */
const AXES = ['pan', 'tilt'];
const round = (n) => Math.round(n * 100) / 100;

function clean(look) {
    if (!look || typeof look !== 'object' || Array.isArray(look)) return null;
    const out = {};
    for (const a of AXES) {
        const r = look[a];
        if (!Array.isArray(r) || r.length !== 2) continue;
        const lo = Number(r[0]), hi = Number(r[1]);
        if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= -1 && hi <= 1 && hi - lo >= 0.1) out[a] = [round(lo), round(hi)];
    }
    return Object.keys(out).length ? out : null;
}

function of(robot) {
    let l = robot && robot.limits;
    if (typeof l === 'string') { try { l = JSON.parse(l); } catch { l = null; } }
    return clean(l && l.look);
}

function narrow(profile, look) {
    if (!profile || !look) return profile;
    const p = JSON.parse(JSON.stringify(profile));
    const names = p.commands && p.commands.actuator && p.commands.actuator.names;
    const axes = p.commands && p.commands.ptz && p.commands.ptz.axes;
    for (const a of AXES) {
        if (!look[a]) continue;
        const cut = (r) => { const lo = Math.max(r[0], look[a][0]), hi = Math.min(r[1], look[a][1]); return lo < hi ? [lo, hi] : r; };
        if (names && names[a] && Array.isArray(names[a].range)) names[a].range = cut(names[a].range);
        if (axes && Array.isArray(axes[a])) axes[a] = cut(axes[a]);
    }
    return p;
}

module.exports = { of, clean, narrow };
