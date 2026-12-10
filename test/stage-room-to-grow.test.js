'use strict';
/**
 * Room for bigger Stage games (12-10, Maticus building Shrimp Quest: "we're at 39,969 of 40,000 characters", more
 * settings, more Game Master tools, glow the game controls, small bars on a character, and a way to make someone a Mod).
 *   - a game's code may be 120,000 characters, and the routes that carry it read bodies up to 512 KB;
 *   - 16 Game Master tools and 100 settings are kept; options up to 24 KB;
 *   - a sprite's glow: steady or pulsing, strength and size, cleaned; four bars at most, each a share and a colour;
 *   - the People card offers Mod, and its route takes it.
 *
 *   node test/stage-room-to-grow.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { MAX_CODE } = require('../server/stage/store');
const { cleanTools, cleanOptionSchema, cleanView } = require('../server/stage/catalog');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

assert.strictEqual(MAX_CODE, 120000, 'a game may be 120,000 characters');
assert.match(read('server/app.js'), /app\.use\(\/\^\\\/api\\\/v1\\\/robots\\\/\[\^\/\]\+\\\/stage\\\/elements\(\\\/\[\^\/\]\+\)\?\$\/, express\.json\(\{ limit: '512kb' \}\)\);/, 'the API takes a 512 KB element body');
assert.match(read('server/web/routes.js'), /prefix: '\/panel\/:id\/stage\/api', guard: \[fromHere, express\.json\(\{ limit: '512kb' \}\)\] \}\);/, 'and so does the owner\'s editor');
assert.match(read('public/stage-editor.js'), /maxlength: '120000'/, 'the editor lets it be typed');
// the body really holds a 120,000-character game, escaped (quotes and newlines double in JSON)
assert.ok(JSON.stringify({ code: '"\n'.repeat(60000) }).length < 512 * 1024, 'a worst-case game fits the body');

const tools = cleanTools(Array.from({ length: 20 }, (_, i) => ({ name: `tool${i}`, label: `Tool ${i}` })));
assert.strictEqual(tools.length, 16, '16 Game Master tools');
const opts = cleanOptionSchema(Array.from({ length: 120 }, (_, i) => ({ key: `opt${i}`, type: 'number', label: `Option ${i}`, min: 0, max: 10, default: 1 })));
assert.strictEqual(opts.length, 100, '100 settings');
assert.match(read('server/stage/catalog.js'), /JSON\.stringify\(options\)\.length > 24576/, 'options up to 24 KB');

const view = cleanView({ sprites: [
    { id: 'a', x: 0.5, y: 0.5, glow: '#66ccff', glowMode: 'steady', glowStrength: 2, glowSize: 9, bars: [{ v: 0.4, color: '#ff5a5f' }, { v: 1.4 }, { v: -1, color: 'red' }, { v: 0.2 }, { v: 0.9 }, { nope: 1 }] },
    { id: 'b', x: 0.2, y: 0.2, glowMode: 'steady', glowStrength: 0.9 },
    { id: 'c', x: 0.3, y: 0.3, glow: '#66ccff', glowMode: 'blink' },
] });
const [a, b, c] = view.sprites;
assert.strictEqual(a.glowMode, 'steady');
assert.strictEqual(a.glowStrength, 1, 'strength held to 1');
assert.strictEqual(a.glowSize, 3, 'size held to 3');
assert.deepStrictEqual(a.bars, [{ v: 0.4, color: '#ff5a5f' }, { v: 1 }, { v: 0 }, { v: 0.2 }], 'four bars at most, each a share 0..1, a colour only when it is one');
assert.ok(!('glowMode' in b) && !('glowStrength' in b), 'no glow, no glow settings');
assert.ok(!('glowMode' in c), 'an unknown mode is left out (it pulses as before)');

const render = read('server/web/render.js');
assert.match(render, /<option value="mod">Mod \(game tools\)<\/option>/, 'the People card offers Mod');
assert.match(read('server/web/routes.js'), /if \(!\['operator', 'mod', 'viewer'\]\.includes\(role\)\)/, 'and its route takes it');

const viewJs = read('public/stage-view.js');
assert.match(viewJs, /const steadyGlow = s\.glowMode === 'steady';/, 'the viewer draws a steady glow');
assert.match(viewJs, /if \(Array\.isArray\(s\.bars\) && s\.bars\.length\)/, 'and the bars');
console.log('stage-room-to-grow: 120,000-character games, 16 tools, 100 settings, game-controlled glow, bars, Mod: passed');
