'use strict';
// Cockpit, the display-only Stage example built on ctx.robot (Task Q, 12-16): loads the template with local-game.js and
// checks its view draws a robot with values (battery, link, status lamp, drive stick/throttles, head dial, sensors) and
// shows "—" with no fake numbers when the robot values are missing.
const assert = require('assert');
const { loadGame } = require('../server/stage/local-game');
const { TEMPLATES, templateCode } = require('../server/stage/games');
const { cleanView } = require('../server/stage/catalog');

const code = templateCode('cockpit');
assert.ok(TEMPLATES.cockpit && TEMPLATES.cockpit.name === 'Cockpit', 'Cockpit is listed beside the other templates');
assert.ok(code && code.split('\n').length <= 205, `the teaching example stays under about 200 lines (${code ? code.split('\n').length : 0})`);
const game = loadGame(code);
assert.strictEqual(game.meta.name, 'Cockpit');
assert.strictEqual(game.meta.input.tap, false, 'display only: no taps');
assert.strictEqual(game.meta.input.chat, false, 'display only: no chat commands');

const ctx = { now: 0, random: () => 0.5, settings: {}, options: {} };
const world = {};
if (game.init) game.init(world);
const texts = (v) => v.shapes.filter((s) => s.kind === 'text').map((s) => s.text);
const ids = (v) => Object.fromEntries(v.shapes.filter((s) => s.id).map((s) => [s.id, s]));

const withValues = cleanView(game.view(world, { ...ctx, robot: {
    online: true, battery_percent: 73.4, latency_ms: 42,
    ready: { why: null, armed: true, link: 'up' },
    drive: { x: 0.5, y: -0.25, left: 0.4, right: -0.2, at: 1700000000000 },
    head: { value: -0.5, at: 1700000000000 },
    sensors: { compass: { heading: 212 }, rssi: -54, temperature: 21.5 },
} }));
assert.ok(withValues.shapes.length > 10 && withValues.shapes.length <= 200, 'the dashboard fits the view');
const text = texts(withValues);
for (const expected of ['Battery 73%', 'Link 42 ms', 'Status: ready', 'L 0.4', 'R -0.2', 'Head -0.5', 'compass: heading 212', 'rssi: -54', 'temperature: 21.5']) {
    assert.ok(text.includes(expected), `the view shows "${expected}" (${text.join(' | ')})`);
}
assert.ok(text.some((t) => /^Stick .*0\.5.*-0\.25/.test(t)), 'the stick label shows drive.x and drive.y');
const s = ids(withValues);
assert.strictEqual(withValues.hud.battery, 73);
assert.deepStrictEqual([withValues.hud.link_ms, withValues.hud.status, withValues.hud.sensors], [42, 'ready', 3]);
assert.deepStrictEqual([withValues.hud.stick_x, withValues.hud.stick_y, withValues.hud.throttle_left, withValues.hud.throttle_right, withValues.hud.head], [0.5, -0.25, 0.4, -0.2, -0.5]);
const bt = s['battery-track']; const bf = s['battery-fill'];
assert.ok(bf && Math.abs(bf.w - bt.w * 0.734) < 0.002, 'the battery gauge fills to battery_percent');
assert.ok(s['link-fill'] && s['link-fill'].w > 0 && s['link-fill'].w < s['link-track'].w, 'the link gauge has a fill');
assert.strictEqual(s['status-lamp'].color, '#22c55e', 'ready.why null lights the status lamp green');
assert.ok(s['stick-knob'].x > 0.51 && s['stick-knob'].y > 0.32, 'the stick moves right and back for x+ y-');
assert.ok(Math.abs(s['throttle-left-fill'].h - 0.28 * 0.7) < 0.002 && Math.abs(s['throttle-right-fill'].h - 0.28 * 0.4) < 0.002, 'left and right throttle bars follow drive.left/right');
assert.ok(s['head-pointer'].x < 0.83 && s['head-needle'], 'the head dial needle moves left for negative head.value');

const waiting = cleanView(game.view(world, { ...ctx, robot: { online: true, ready: { why: 'not_armed' } } }));
assert.ok(texts(waiting).includes('Status: not_armed'), 'ready.why is named');
assert.strictEqual(ids(waiting)['status-lamp'].color, '#f59e0b', 'a reason lights the status lamp amber');
assert.ok(texts(waiting).includes('Battery —') && texts(waiting).includes('Link —'), 'missing readings stay —');

for (const emptyCtx of [{ ...ctx, robot: {} }, { ...ctx }]) {
    const empty = cleanView(game.view(world, emptyCtx));
    const emptyText = texts(empty);
    for (const label of ['Battery —', 'Link —', 'Status: —', 'Stick —', 'L —', 'R —', 'Head —', 'sensors: —']) {
        assert.ok(emptyText.includes(label), `an empty robot shows "${label}" (${emptyText.join(' | ')})`);
    }
    assert.ok(!emptyText.some((t) => /%|\bms\b|Battery \d|Link \d|Head -?\d|^[LR] -?\d/.test(t)), 'no invented numbers');
    const es = ids(empty);
    for (const absent of ['battery-fill', 'link-fill', 'throttle-left-fill', 'throttle-right-fill', 'head-pointer', 'head-needle']) assert.ok(!es[absent], `no ${absent} for an empty robot`);
    assert.strictEqual(es['status-lamp'].color, '#93a0b4', 'no ready report: the lamp is grey');
    for (const k of ['battery', 'link_ms', 'status', 'stick_x', 'stick_y', 'throttle_left', 'throttle_right', 'head']) assert.strictEqual(empty.hud[k], '—', `hud.${k} is —`);
}
console.log('stage-cockpit: Cockpit draws ctx.robot with values and shows — with no fake numbers for an empty robot');
