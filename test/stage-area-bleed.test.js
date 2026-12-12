'use strict';
/**
 * A game's play area (12-12, Maticus's cockpit): meta.area 'picture' (the default: the picture as the page draws it) or
 * 'fill' (the whole player, bars and all); meta.bleed 0 to 0.1 lets art run that share past the area's edges instead of
 * being cut there (a cockpit's frame drawn at x: -0.03).
 *
 *   node test/stage-area-bleed.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { metaOf } = require('../server/stage/games');

assert.strictEqual(metaOf({ area: 'fill' }, 'x').area, 'fill');
assert.ok(!('area' in metaOf({ area: 'picture' }, 'x')), 'the default is not stored');
assert.ok(!('area' in metaOf({ area: 'everything' }, 'x')));
assert.strictEqual(metaOf({ bleed: 0.04 }, 'x').bleed, 0.04);
assert.strictEqual(metaOf({ bleed: 0.5 }, 'x').bleed, 0.1, 'at most 0.1');
assert.ok(!('bleed' in metaOf({ bleed: -1 }, 'x')));
assert.ok(!('bleed' in metaOf({ bleed: 'lots' }, 'x')));

const games = fs.readFileSync(path.join(__dirname, '..', 'server', 'stage', 'games.js'), 'utf8');
assert.match(games, /\.\.\.\(g\.meta && g\.meta\.area \? \{ area: g\.meta\.area \} : \{\}\), \.\.\.\(g\.meta && g\.meta\.bleed \? \{ bleed: g\.meta\.bleed \} : \{\}\),/, 'viewers\' frames carry both');
assert.match(games, /backdrop: backdropOf\(g\), \.\.\.\(m\.area \? \{ area: m\.area \} : \{\}\), \.\.\.\(m\.bleed \? \{ bleed: m\.bleed \} : \{\}\),/, 'and the recordings\'');

const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
assert.match(view, /const gameFills = !!\(overlayMode && frame && frame\.game && frame\.game\.area === 'fill'\);\n\s+if \(fillAll \|\| gameFills\) box = \{ x: 0, y: 0, w: r\.width, h: r\.height \};/);
assert.match(view, /const bl = Math\.max\(0, Math\.min\(0\.1, Number\(frame\.game\.bleed\) \|\| 0\)\);\n\s+g\.beginPath\(\); g\.rect\(area\.x - bl \* area\.w, area\.y - bl \* area\.h, area\.w \* \(1 \+ 2 \* bl\), area\.h \* \(1 \+ 2 \* bl\)\); g\.clip\(\);/);
assert.match(view, /if \(fills !== layer\.__ovsFills\) \{ layer\.__ovsFills = fills; size\(\); \}/, 'a game that changes its area lays out again');
assert.match(fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8'), /\*\*The play area\.\*\* Over a stream the play area is the picture exactly as the page draws it/);
console.log('stage area and bleed: the picture or the whole player; art may run past the edges');
