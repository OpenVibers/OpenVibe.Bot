// Cockpit: a display-only Stage example built on ctx.robot (openvibe.bot/docs/stage). It draws a robot dashboard with
// the view's existing primitives (shapes and words): a battery gauge, a link gauge, a status lamp, a moving drive stick,
// two throttle bars, a head-tilt dial and a small sensor list. Nothing here plays a game or commands the robot.
//
// What the game reads (all optional and read-only; see "What a game and its elements can read" in docs/stage.md):
//   ctx.robot.battery_percent  0..100, or null
//   ctx.robot.latency_ms       round trip in ms, or null
//   ctx.robot.ready.why        null/word: null is ready, else offline, stop, link_down, not_armed, remote_off
//   ctx.robot.drive.x / .y     stick sideways (right +) and forward (up +), -1..1
//   ctx.robot.drive.left / .right  left and right track throttles, -1..1
//   ctx.robot.head.value       head tilt, -1 down to 1 up
//   ctx.robot.sensors          declared readouts (compass, gyro, tilt, rssi, …); never invented here
//
// Coordinates are shares of the play area: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom). Shapes are drawn in order:
// rect x/y is its top-left corner, circle/ring/text x/y is its centre; sizes w/h are shares of the height for radius
// and round, while rect w is a share of the width. Missing values show as an em dash (—), never a made-up number.
const D = '—';
const C = {
  panel: '#081020', track: '#1b2a44', ink: '#e8edf7', muted: '#93a0b4', accent: '#3b82f6',
  ok: '#22c55e', warn: '#f59e0b', bad: '#ef4444',
};
const META = {
  name: 'Cockpit',
  description: 'A display-only robot cockpit built on ctx.robot: battery and link gauges, status lamp, drive stick and throttles, head dial and sensors. A teaching example for robot data.',
  tick_hz: 10,
  backdrop: 'plain',
  input: { tap: false, chat: false },
  join: 'Cockpit',
};

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round2 = (v) => Math.round(v * 100) / 100;
// A value counts as present when it is a number and either has a timestamp (a real command arrived) or is non-zero.
// This keeps the shared all-zero, no-command default showing "—" instead of pretending 0 is a measurement.
const present = (v, at) => (v != null && (at != null || v !== 0) ? v : null);
const fmt = (v) => (v == null ? D : String(round2(v)));
const sensorText = (v) => {
  if (v == null) return D;
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : D;
  if (typeof v === 'boolean' || typeof v === 'string') return String(v).slice(0, 18);
  if (typeof v === 'object') {
    const parts = Object.entries(v).slice(0, 3).filter(([, x]) => x == null || typeof x !== 'object').map(([k, x]) => `${k} ${sensorText(x)}`);
    return parts.length ? parts.join(' ') : D;
  }
  return D;
};

module.exports = {
  meta: META,

  init(world) {
    world.t = 0;
  },

  tick(world, dt) {
    world.t += dt || 0;
  },

  view(world, ctx) {
    const robot = ctx && ctx.robot && typeof ctx.robot === 'object' ? ctx.robot : {};
    const battery = finite(robot.battery_percent);
    const latency = finite(robot.latency_ms);
    const ready = robot.ready && typeof robot.ready === 'object' ? robot.ready : null;
    const readyKnown = !!ready && Object.prototype.hasOwnProperty.call(ready, 'why');
    const why = readyKnown && ready.why != null ? String(ready.why) : null;
    const status = readyKnown ? (why || 'ready') : null;

    const sensors = robot.sensors && typeof robot.sensors === 'object' && !Array.isArray(robot.sensors) ? robot.sensors : {};
    const driveObj = robot.drive && typeof robot.drive === 'object' ? robot.drive : {};
    const driveAt = driveObj.at == null ? null : driveObj.at;
    const dx = present(finite(driveObj.x), driveAt);
    const dy = present(finite(driveObj.y), driveAt);
    const left = present(finite(driveObj.left), driveAt);
    const right = present(finite(driveObj.right), driveAt);
    const headObj = robot.head && typeof robot.head === 'object' ? robot.head : {};
    const headAt = headObj.at == null ? null : headObj.at;
    const head = present(finite(headObj.value), headAt);

    const shapes = [];
    const rect = (o) => shapes.push(Object.assign({ kind: 'rect' }, o));
    const text = (o) => shapes.push(Object.assign({ kind: 'text' }, o));
    const ring = (o) => shapes.push(Object.assign({ kind: 'ring' }, o));
    const circle = (o) => shapes.push(Object.assign({ kind: 'circle' }, o));

    // Three soft panels: gauges and sensors on the left, the drive stick and throttles in the middle, the head dial right.
    for (const [id, x, w] of [['panel-gauges', 0.03, 0.30], ['panel-drive', 0.36, 0.30], ['panel-head', 0.69, 0.28]]) {
      rect({ id, x, y: 0.07, w, h: 0.86, round: 0.025, color: C.panel, alpha: 0.55 });
    }

    // Battery gauge: the fill is battery_percent / 100 of the track; null stays a track and "—".
    text({ id: 'battery-label', x: 0.055, y: 0.15, size: 0.036, align: 'left', color: C.ink, text: `Battery ${battery == null ? D : Math.round(battery) + '%'}` });
    rect({ id: 'battery-track', x: 0.055, y: 0.18, w: 0.25, h: 0.055, round: 0.018, color: C.track });
    if (battery != null) rect({ id: 'battery-fill', x: 0.055, y: 0.18, w: 0.25 * clamp(battery / 100, 0, 1), h: 0.055, round: 0.018, color: battery <= 20 ? C.bad : C.ok });

    // Link gauge: a lower latency fills more of the bar (500 ms or more is empty); null stays "—".
    text({ id: 'link-label', x: 0.055, y: 0.275, size: 0.036, align: 'left', color: C.ink, text: `Link ${latency == null ? D : Math.round(latency) + ' ms'}` });
    rect({ id: 'link-track', x: 0.055, y: 0.305, w: 0.25, h: 0.055, round: 0.018, color: C.track });
    if (latency != null) rect({ id: 'link-fill', x: 0.055, y: 0.305, w: 0.25 * clamp(1 - latency / 500, 0, 1), h: 0.055, round: 0.018, color: latency <= 120 ? C.ok : latency <= 300 ? C.warn : C.bad });

    // Status lamp: green when ready.why is null, amber when it names a reason, grey when no report arrived.
    circle({ id: 'status-lamp', x: 0.07, y: 0.405, r: 0.018, color: readyKnown ? (why ? C.warn : C.ok) : C.muted });
    text({ id: 'status-label', x: 0.10, y: 0.405, size: 0.032, align: 'left', color: C.ink, text: `Status: ${status == null ? D : status}` });

    // Every declared sensor, one small line each; when there are none the list says "—".
    const sensorEntries = Object.entries(sensors).filter(([, v]) => v !== undefined).slice(0, 6);
    const sensorLines = sensorEntries.length
      ? sensorEntries.map(([k, v]) => `${String(k).slice(0, 14)}: ${sensorText(v)}`.slice(0, 48))
      : [`sensors: ${D}`];
    text({ id: 'sensors-heading', x: 0.055, y: 0.50, size: 0.028, align: 'left', color: C.muted, text: 'Sensors' });
    sensorLines.forEach((line, i) => text({ id: `sensor-${i}`, x: 0.055, y: 0.54 + i * 0.048, size: 0.026, align: 'left', color: C.ink, text: line }));

    // Drive stick: a ring with a knob at (drive.x, drive.y); right is +x and forward is -y on the screen.
    text({ id: 'stick-label', x: 0.51, y: 0.15, size: 0.036, align: 'center', color: C.ink, text: `Stick ${dx == null || dy == null ? D : `${fmt(dx)}, ${fmt(dy)}`}` });
    ring({ id: 'stick-base', x: 0.51, y: 0.32, r: 0.105, width: 0.007, color: C.track });
    circle({ id: 'stick-knob', x: 0.51 + clamp(dx || 0, -1, 1) * 0.08, y: 0.32 - clamp(dy || 0, -1, 1) * 0.08,
      r: 0.028, color: dx == null && dy == null ? C.muted : C.accent });

    // Left and right track throttles: two vertical bars from -1 (empty) to +1 (full).
    const barY = 0.52; const barH = 0.28;
    text({ id: 'left-label', x: 0.425, y: 0.475, size: 0.03, align: 'center', color: C.ink, text: `L ${left == null ? D : fmt(left)}` });
    text({ id: 'right-label', x: 0.595, y: 0.475, size: 0.03, align: 'center', color: C.ink, text: `R ${right == null ? D : fmt(right)}` });
    for (const [side, x, v] of [['left', 0.40, left], ['right', 0.57, right]]) {
      rect({ id: `throttle-${side}-track`, x, y: barY, w: 0.05, h: barH, round: 0.015, color: C.track });
      if (v != null) {
        const h = clamp((v + 1) / 2, 0, 1) * barH;
        rect({ id: `throttle-${side}-fill`, x, y: barY + barH - h, w: 0.05, h, round: 0.015, color: v < 0 ? C.warn : C.accent });
      }
    }

    // Head tilt dial: a ring and a needle from -1 (left/down) to +1 (right/up); nothing points when the value is empty.
    text({ id: 'head-label', x: 0.83, y: 0.15, size: 0.036, align: 'center', color: C.ink, text: `Head ${head == null ? D : fmt(head)}` });
    const hx = 0.83; const hy = 0.36; const hr = 0.12;
    ring({ id: 'head-dial', x: hx, y: hy, r: hr, width: 0.008, color: C.track });
    if (head != null) {
      const a = clamp(head, -1, 1) * Math.PI / 2;
      const px = hx + Math.sin(a) * hr * 0.72; const py = hy - Math.cos(a) * hr * 0.72;
      shapes.push({ kind: 'line', id: 'head-needle', x: hx, y: hy, x2: px, y2: py, width: 0.008, color: C.accent });
      circle({ id: 'head-pointer', x: px, y: py, r: 0.018, color: C.accent });
    }

    // The same readings as HUD values, ready for text/stat/meter elements to bind with {game.hud.<name>}.
    return {
      sprites: [],
      dots: [],
      shapes,
      hud: {
        battery: battery == null ? D : Math.round(battery),
        link_ms: latency == null ? D : Math.round(latency),
        status: status == null ? D : status,
        stick_x: dx == null ? D : round2(dx),
        stick_y: dy == null ? D : round2(dy),
        throttle_left: left == null ? D : round2(left),
        throttle_right: right == null ? D : round2(right),
        head: head == null ? D : round2(head),
        sensors: Object.keys(sensors).length,
      },
      events: [],
    };
  },
};
