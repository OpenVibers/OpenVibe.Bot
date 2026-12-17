'use strict';
/**
 * The Stage guide's data reference stays true (12-16: Maticus's cockpit agent had to ask which values a game and its
 * elements can read; the guide's own example, {robot.battery.percent}, could never fill: robot_state.battery is 0 to 1).
 *   - every binding the reference lists is one Bot accepts (catalog's real grammar);
 *   - the robot's public state the reference describes is what realtime.js publicState() sends;
 *   - the old wrong path is gone from the guide, the editor, the MCP text and the pages;
 *   - the MCP text points agents at the reference.
 *   node test/stage-data-reference.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { cleanElement } = require('../server/stage/catalog');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const guide = read('docs/stage.md');
const ref = guide.slice(guide.indexOf('## What a game and its elements can read'), guide.indexOf('\n## meta'));
assert.ok(ref.length > 2000, 'the reference section is there');

// [a binding an agent would write, the words the reference uses for it]
const listed = [['game.hud.food', 'game.hud.<name>'], ['game.you.food', 'game.you.<name>'], ['game.board.top', 'game.board.<name>'],
    ['game.players', 'game.players'], ['stage.players', 'stage.players'], ['stage.viewers', 'stage.viewers'], ['poll.p1.total', 'poll.<element id>.total'],
    ['robot.online', 'robot.online'], ['robot.latency_ms', 'robot.latency_ms'], ['robot.battery', 'robot.battery'],
    ['robot.battery_percent', 'robot.battery_percent'], ['robot.ready.why', 'robot.ready.why'],
    ['robot.ready.yaw_from_center', 'robot.ready.yaw_from_center'], ['robot.ready.settings.speed_stage', '.settings.<name>'],
    ['robot.sensors.compass', 'robot.sensors.<key>'], ['robot.sensors.p7_battery', 'robot.sensors.p7_battery'],
    ['robot.drive.x', 'robot.drive.x'], ['robot.drive.y', 'robot.drive.y'], ['robot.drive.left', 'robot.drive.left'],
    ['robot.drive.right', 'robot.drive.right'], ['robot.drive.at', 'robot.drive.at'],
    ['robot.head.value', 'robot.head.value'], ['robot.head.at', 'robot.head.at']];
for (const [b, words] of listed) {
    assert.ok(ref.includes(words), `the reference names ${words}`);
    const c = cleanElement({ kind: 'mod', props: { title: 'check', values: [b], presses: [] } });
    assert.deepStrictEqual(c.props.values, [b], `Bot accepts ${b}`);
}

// The reference says each robot path is in both game code (ctx.robot.…) and elements ({robot.…}), and adds battery_percent.
for (const [gamePath, elementPath] of [['ctx.robot.online', '{robot.online}'], ['ctx.robot.battery_percent', '{robot.battery_percent}'],
    ['ctx.robot.drive.y', '{robot.drive.y}'], ['ctx.robot.drive.left', '{robot.drive.left}'], ['ctx.robot.head.value', '{robot.head.value}'],
    ['ctx.robot.head.at', '{robot.head.at}']]) {
    assert.ok(ref.includes(gamePath) && ref.includes(elementPath), `the reference lists both ${gamePath} and ${elementPath}`);
}
assert.ok(ref.includes('ctx.robot') && /\*?ctx\.robot\*?[^\n]*frozen/i.test(ref), 'the reference says ctx.robot is frozen and public');
assert.ok(!/Today's catch/.test(ref), 'the telemetry-first catch is gone once the resolver reads top-level state');
assert.ok(!/not on a stage yet|is being added/i.test(ref), 'drive and head are documented as available, not coming');
assert.match(ref, /sensor\.<name>/);
assert.match(ref, /SENSOR_KEYS/);
for (const key of ['compass', 'tilt', 'rssi', 'telemetry.sensors.compass']) assert.ok(ref.includes(key), `the reference names ${key}`);
assert.match(read('docs/protocol.md'), /telemetry\.sensors\.compass/, 'robot drivers are told the LOOI sensor shape');
assert.match(read('server/web/docs.js'), /telemetry\.sensors/, 'the driver page mentions sensor telemetry');

const realtime = read('server/realtime.js');
const pub = realtime.slice(realtime.indexOf('function publicState('), realtime.indexOf('function broadcast('));
for (const k of ['online', 'latency_ms', 'battery', 'battery_percent', 'ready', 'drive', 'head', 'sensors']) assert.ok(pub.includes(k), `publicState sends ${k}`);
assert.match(ref, /`robot\.battery`[^\n]*0 to 1/, 'battery is documented as 0 to 1, as robot_state sends it');
assert.match(ref, /`robot\.battery_percent`[^\n]*0 to 100/, 'battery_percent is documented as 0 to 100');
assert.match(ref, /\*\*Never on a stage:\*\*/, 'what a stage never gets is stated');
assert.match(ref, /never give a stage|nothing on a\s+stage can command the robot/i, 'read-only is stated');

for (const p of ['docs/stage.md', 'public/stage-editor.js', 'server/stage/mcp.js', 'server/stage/catalog.js', 'server/web/docs.js', 'server/web/routes.js']) {
    assert.ok(!read(p).includes('robot.battery.percent'), `${p} no longer teaches robot.battery.percent`);
}
assert.ok(read('server/stage/mcp.js').includes('docs/stage.md#what-a-game-and-its-elements-can-read'), 'the MCP text points at the reference');
assert.ok(read('server/stage/mcp.js').includes('ctx.robot') && read('server/stage/mcp.js').includes('robot.drive'), 'the MCP text teaches ctx.robot and drive/head');
assert.ok(!read('server/stage/mcp.js').includes('no robot state in game code yet'), 'the MCP text no longer says games cannot read the robot');
assert.ok(read('AGENTS.md').includes('## Stage: where each readable value comes from'), 'AGENTS.md says where each value comes from');
console.log('stage-data-reference: the guide\'s data reference matches what Bot accepts and sends');
