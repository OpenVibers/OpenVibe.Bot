'use strict';
// Room for a game's looks (12-12, Maticus: Shrimp Quest's 12 looks were full, and a pack adding his LOOI mech answered 201
// with its 8 looks silently dropped): 48 looks a game and 16 animations a look; over either is an error that says so, a pack
// that would not fit is refused before anything is uploaded, and the Look tab counts the looks and can rename and delete.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { cleanElement, MAX_LOOKS, MAX_ANIMS } = require('../server/stage/catalog');

assert.strictEqual(MAX_LOOKS, 48);
assert.strictEqual(MAX_ANIMS, 16);
const look = (anims = 2) => ({ frame_w: 64, frame_h: 64, anims: Object.fromEntries(Array.from({ length: anims }, (_, i) => [`a${i}`, { row: i, frames: 4, fps: 8 }])) });
const styles = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`look${i}`, look()]));

const ok = cleanElement({ kind: 'game', props: { template: 'shrimp-quest', styles: styles(48) } });
assert.strictEqual(Object.keys(ok.props.styles).length, 48, '48 looks are kept, all of them');
assert.throws(() => cleanElement({ kind: 'game', props: { template: 'shrimp-quest', styles: styles(49) } }), /at most 48 looks \(this has 49\): delete some in the Look tab/);
const burst = cleanElement({ kind: 'game', props: { template: 'shrimp-quest', styles: { mech: look(16) } } });
assert.strictEqual(Object.keys(burst.props.styles.mech.anims).length, 16, 'a burst of 8 frames plus idle and more fits');
assert.throws(() => cleanElement({ kind: 'game', props: { template: 'shrimp-quest', styles: { mech: look(17) } } }), /at most 16 animations \(this has 17\)/);

// The game's own list of looks (meta.styles) has the same room.
const { metaOf } = require('../server/stage/games');
assert.strictEqual(metaOf({ styles: Array.from({ length: 60 }, (_, i) => `s${i}`) }, 'x').styles.length, 48);

const pack = fs.readFileSync(path.join(__dirname, '..', 'server', 'stage', 'pack.js'), 'utf8');
assert.match(pack, /if \(have\.length \+ adds\.length > MAX_LOOKS\) \{\n\s+throw bad\(`this pack adds/, 'a pack that would not fit is refused');
assert.ok(pack.indexOf('if (have.length + adds.length > MAX_LOOKS)') < pack.indexOf('const uploaded = new Map();'), 'before anything is uploaded');
assert.doesNotMatch(pack, /m\.characters : \[\]\)\.slice\(0, 8\)/, 'no silent cut of a pack\'s characters');

const editor = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
assert.match(editor, /lookCount\.textContent = `\$\{n\} \/ \$\{MAX_LOOKS\} looks`;/, 'the counter');
assert.match(editor, /Object\.keys\(p\.styles\)\.filter\(\(k\) => !keys\.has\(k\)\)/, 'every look kept, even one the game\'s list does not name');
assert.match(editor, /text: 'Rename' \}\);[\s\S]*text: 'Delete' \}\);/, 'rename and delete on each look');
assert.match(editor, /delete p\.styles\[key\];\n\s+const rows = listRows\(\); if \(rows\) setRows\(rows\.filter/, 'a deleted look leaves the game\'s list too');
assert.match(editor, /const dup = el\('button', 'se-btn is-quiet', \{ type: 'button', text: 'Duplicate' \}\);/, 'duplicate a look');
assert.match(editor, /while \(p\.styles\[`\$\{base\}\$\{n\}`\]\) n\+\+;/, 'under the next free name');
assert.match(editor, /row\.append\(ren, dup, del\);/);
assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8'), /position: absolute; inset: 0 0 14% 0;/, 'the tank\'s bubbles stay in the water');
assert.match(editor, /if \(src && new RegExp\(`\['"\\`\]\$\{key\}\['"\\`\]`\)\.test\(src\)\) where\.push\('its code names it'\);/, 'a delete says when the game uses the look');
assert.match(editor, /`The game uses it \(\$\{where\.join\(', '\)\}\): delete anyway\?`/);
console.log('stage looks room: 48 looks, 16 animations, errors instead of silent cuts, a counter, rename and delete');
