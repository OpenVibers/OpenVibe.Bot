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
    ['robot.online', 'robot.online'], ['robot.latency_ms', 'robot.latency_ms'], ['robot.battery', 'robot.battery'], ['robot.ready.why', 'robot.ready.why'],
    ['robot.ready.yaw_from_center', 'robot.ready.yaw_from_center'], ['robot.ready.settings.speed_stage', '.settings.<name>'],
    ['robot.sensors.compass', 'robot.sensors.<key>'], ['robot.sensors.p7_battery', 'robot.sensors.p7_battery']];
for (const [b, words] of listed) {
    assert.ok(ref.includes(words), `the reference names ${words}`);
    const c = cleanElement({ kind: 'mod', props: { title: 'check', values: [b], presses: [] } });
    assert.deepStrictEqual(c.props.values, [b], `Bot accepts ${b}`);
}

const realtime = read('server/realtime.js');
const pub = realtime.slice(realtime.indexOf('function publicState('), realtime.indexOf('function broadcast('));
for (const k of ['online', 'latency_ms', 'battery', 'ready', 'sensors']) assert.ok(pub.includes(k), `publicState sends ${k}`);
assert.match(ref, /`robot\.battery` \| 0 to 1/, 'battery is documented as 0 to 1, as robot_state sends it');
assert.match(ref, /\*\*Never on a stage:\*\*/, 'what a stage never gets is stated');
assert.match(ref, /never give a stage|nothing on a\s+stage can command the robot/i, 'read-only is stated');

for (const p of ['docs/stage.md', 'public/stage-editor.js', 'server/stage/mcp.js', 'server/stage/catalog.js', 'server/web/docs.js', 'server/web/routes.js']) {
    assert.ok(!read(p).includes('robot.battery.percent'), `${p} no longer teaches robot.battery.percent`);
}
assert.ok(read('server/stage/mcp.js').includes('docs/stage.md#what-a-game-and-its-elements-can-read'), 'the MCP text points at the reference');
assert.ok(read('AGENTS.md').includes('## Stage: where each readable value comes from'), 'AGENTS.md says where each value comes from');
console.log('stage-data-reference: the guide\'s data reference matches what Bot accepts and sends');
