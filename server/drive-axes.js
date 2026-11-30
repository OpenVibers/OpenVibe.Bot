'use strict';

/**
 * What a drive's axes mean, in one place (docs/protocol.md): `throttle` + is forward and `steer` + a right turn; `x` + is
 * forward, `y` + is to the left and `rotation` + is counter-clockwise (ROS REP 103: what Link's adeept_adr036 and ros2
 * drivers do with them).
 *
 * 2026-11-30, the owner on the Adeept (mecanum): "moving around is weird because the movement moves the mecanum and
 * doesn't have the ability to turn". The panel had read `x` as sideways and `y` as forward: pushing the stick up slid the
 * robot left, pushing it right drove it forward, and turning on the spot was only a pair of buttons with its arrows the
 * wrong way round. Every place that turns a person's "forward" or "right" into axes asks this module: the joystick, the
 * keys, the gamepad, the direction buttons and the routines.
 */

const has = (axes, a) => !!axes && Array.isArray(axes[a]);

/**
 * { fwd, turn, turnRight, slide, slideRight }: the forward axis, the turning axis and the sign of a right turn on it, the
 * sideways axis (a robot that strafes) and the sign of a slide to the right. A missing one is null.
 */
function driveMap(axes = {}) {
    const fwd = has(axes, 'throttle') ? 'throttle' : has(axes, 'x') ? 'x' : null;
    const turn = has(axes, 'steer') ? 'steer' : has(axes, 'rotation') ? 'rotation' : null;
    const slide = has(axes, 'y') ? 'y' : null;
    return { fwd, turn, turnRight: turn === 'rotation' ? -1 : turn ? 1 : 0, slide, slideRight: slide ? -1 : 0 };
}

/**
 * The joystick's axes: up is `y` (forward), right is `x` (a right turn, else a slide right). `flip` lists the axes whose +
 * is to the left, so the stick's right sends their low end. `slide` names the sideways axis when the robot both turns and
 * strafes: the stick's left and right then switch between turning and sliding (the button beside it). Null: no stick.
 */
function stickOf(axes = {}) {
    const m = driveMap(axes);
    const x = m.turn || m.slide;
    if (!m.fwd && !x) return null;
    const stick = {};
    if (x) stick.x = x;
    if (m.fwd) stick.y = m.fwd;
    const flip = ['rotation', 'y'].filter((a) => has(axes, a));
    if (flip.length) stick.flip = flip;
    if (m.turn && m.slide) stick.slide = m.slide;
    return stick;
}

module.exports = { driveMap, stickOf };
