'use strict';
/**
 * The robot's public state as a stage game sees it (ctx.robot), built from the same publicState() a watcher gets
 * (server/realtime.js) and frozen so game code can read it but never change it or command the robot through it.
 *   { online, latency_ms, battery, battery_percent, ready, sensors, drive, head }
 * drive is zeroed after 500 ms without input; head keeps its last value. No person, id or subject is ever in here.
 */
const ZERO_DRIVE = Object.freeze({ x: 0, y: 0, left: 0, right: 0, at: null });
const ZERO_HEAD = Object.freeze({ value: 0, at: null });
const EMPTY_ROBOT = Object.freeze({
    online: false, latency_ms: null, battery: null, battery_percent: null, ready: null,
    sensors: Object.freeze({}), drive: ZERO_DRIVE, head: ZERO_HEAD,
});

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const nullable = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function freezeDeep(v) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v);
        for (const k of Object.keys(v)) freezeDeep(v[k]);
    }
    return v;
}
const cloneJson = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** A fresh, deep-frozen robot context from the public view (or defaults when a stage has no robot state yet). */
function robotContext(raw) {
    const src = raw && typeof raw === 'object' ? raw : EMPTY_ROBOT;
    const battery = nullable(src.battery);
    const batteryPercent = nullable(src.battery_percent) != null
        ? Math.round(Math.max(0, Math.min(100, nullable(src.battery_percent))))
        : battery != null ? Math.round(Math.max(0, Math.min(1, battery)) * 100) : null;
    const sensors = src.sensors && typeof src.sensors === 'object' && !Array.isArray(src.sensors) ? cloneJson(src.sensors) : {};
    const drive = src.drive && typeof src.drive === 'object' ? src.drive : {};
    const head = src.head && typeof src.head === 'object' ? src.head : {};
    return freezeDeep({
        online: !!src.online,
        latency_ms: nullable(src.latency_ms),
        battery,
        battery_percent: batteryPercent,
        ready: src.ready == null ? null : cloneJson(src.ready),
        sensors,
        drive: { x: num(drive.x), y: num(drive.y), left: num(drive.left), right: num(drive.right), at: nullable(drive.at) },
        head: { value: num(head.value), at: nullable(head.at) },
    });
}

module.exports = { EMPTY_ROBOT, robotContext, freezeDeep };
