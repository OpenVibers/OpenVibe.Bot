'use strict';
// How strongly the stage draws over a stream, each viewer's own choice per robot (12-12, plan 10j; the owner on Maticus's
// cockpit: "configurability and customization"): Overlay full, faint (the stream shows through) or off (only the chips,
// and presses reach the video). Kept in the browser per robot; only over a stream; on the bar and in a phone's sheet.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
const start = src.indexOf("    const OVERLAY_LOOKS = [['full', 'Overlay: full'], ['faint', 'Overlay: faint'], ['off', 'Overlay: off']];");
const end = src.indexOf('    function applyLook()');
assert.ok(start > 0 && end > start, 'the setting sits before applyLook');

const store = new Map();
let narrow = false; let ownerPhone = null;
const ctx = {
    controls: () => (ownerPhone ? { bar: 'top', phone: ownerPhone } : { bar: 'top' }),
    isNarrow: () => narrow,
    doc: { querySelector: () => ({ dataset: { robotId: 'rob_1' } }) },
    win: { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) } },
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}\nthis.read = () => { readLook(); return look; };`, ctx);
assert.strictEqual(ctx.read(), 'full', 'full until a viewer chooses');
store.set('ov-stage-look:rob_1', 'faint');
assert.strictEqual(ctx.read(), 'faint', 'kept per robot in this browser');
store.set('ov-stage-look:rob_1', '<script>');
assert.strictEqual(ctx.read(), 'full', 'anything else is full');
// The stage owner's phone default (12-12): a phone viewer who has not chosen gets it; a computer, or a choice, wins.
store.delete('ov-stage-look:rob_1');
ownerPhone = 'off'; narrow = true;
assert.strictEqual(ctx.read(), 'off', 'a phone takes the owner\'s choice for phones');
narrow = false;
assert.strictEqual(ctx.read(), 'full', 'a computer does not');
narrow = true; store.set('ov-stage-look:rob_1', 'full');
assert.strictEqual(ctx.read(), 'full', 'the viewer\'s own choice, even full, wins');
store.delete('ov-stage-look:rob_1'); ownerPhone = 'nonsense';
assert.strictEqual(ctx.read(), 'full', 'anything else is full');
ctx.win.localStorage.getItem = () => { throw new Error('refused'); };
ownerPhone = 'faint';
assert.strictEqual(ctx.read(), 'faint', 'storage refused on a phone: the owner\'s choice');

// Off hands presses back to the video; the chip cycles and keeps the choice; the bar and a phone's sheet carry it.
assert.match(src, /const want = !\(overlayMode && look === 'off'\) && !!\(frame && frame\.game/);
assert.match(src, /look = OVERLAY_LOOKS\[\(i \+ 1\) % OVERLAY_LOOKS\.length\]\[0\];\n\s+try \{ win\.localStorage\.setItem\(lookKey\(\), look\); \}/);
assert.match(src, /if \(overlayMode && !backdropOn && !\(playing && narrowNow\)\) bar\.append\(lookChip\(\)\);/);
assert.match(src, /if \(overlayMode && !backdropOn\) foot\.append\(lookChip\(\)\);/);
assert.match(src, /if \(overlayMode\) \{ readLook\(\); layer\.dataset\.look = look; \}/);
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
assert.match(css, /\.stage-layer\.is-overlay\[data-look="faint"\] \.stage-canvas, \.stage-layer\.is-overlay\[data-look="faint"\] \.stage-elements \{ opacity: \.4; \}/);
assert.match(css, /\.stage-layer\.is-overlay\[data-look="off"\] \.stage-canvas, \.stage-layer\.is-overlay\[data-look="off"\] \.stage-elements \{ opacity: 0; visibility: hidden; \}/);
// The owner's choice is kept with the buttons' place (controls.phone): faint or off; full is left out; nothing else.
const { cleanControls } = require('../server/stage/catalog');
assert.strictEqual(JSON.stringify(cleanControls({ bar: 'bottom', phone: 'off' })), JSON.stringify({ bar: 'bottom', phone: 'off' }));
assert.strictEqual(JSON.stringify(cleanControls({ phone: 'faint' })), JSON.stringify({ bar: 'top', phone: 'faint' }));
assert.strictEqual(JSON.stringify(cleanControls({ phone: 'full' })), JSON.stringify({ bar: 'top' }));
assert.strictEqual(JSON.stringify(cleanControls({ phone: '<b>' })), JSON.stringify({ bar: 'top' }));
const editor = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
assert.match(editor, /el\('span', 'se-label', \{ text: 'On a phone' \}\),\n\s+chips\(\[\['full', 'Full'\], \['faint', 'Faint'\], \['off', 'Hidden'\]\], phone, pickPhone, 'How the game shows on a phone'\)/);
assert.match(editor, /if \(k !== 'own'\) \{ p\.controls = withPhone\(\{ bar: k \}\); return; \}/, 'changing where the buttons sit keeps the phone choice');
// Above the page's own controls (12-12, Maticus: the cockpit's Join sat under Live's scrub bar): the page's safe area
// (ov-bot-safe) keeps the sheets, the bottom bar, your card, the phone's chip and the pad above it.
assert.match(src, /if \(d\.type === 'ov-bot-safe'\) \{\n\s+const px = Math\.max\(0, Math\.min\(240, Math\.round\(Number\(d\.bottom\) \|\| 0\)\)\);/);
assert.match(src, /function keepAbove\(\) \{\n\s+if \(!layer\) return;\n\s+layer\.style\.setProperty\('--stage-safe-b', `\$\{safeB\}px`\);\n\s+fitSheet\(\);/);
const pcss = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
assert.match(pcss, /\.stage-layer\.is-overlay \.stage-sheet \{ bottom: calc\(var\(--stage-safe-b, 0px\) \+ 10px\); max-height: calc\(100% - var\(--stage-safe-b, 0px\) - 20px\); \}/);
assert.match(pcss, /\.stage-layer\.is-overlay \.stage-me, \.stage-layer\.is-overlay \.stage-pad \{ bottom: max\(calc\(14% \+ 6px\), calc\(var\(--stage-safe-b, 0px\) \+ 6px\)\); \}/);
// A piece the owner placed keeps above the page's controls too: the floor is the page's own measure when it gave one.
assert.match(src, /const floor = overlayMode \? \(safeB > 0 \? L\.height - safeB : L\.height \* 0\.86\) : L\.height;/);
assert.match(src, /if \(px !== safeB\) \{ safeB = px; keepAbove\(\); placeChrome\(\); \}/);
assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8'), /\.stage-layer\.is-overlay\.is-narrow \.stage-chip\.stage-look \{ min-height: 30px;/, 'a quiet pill on a phone; Play stays the strong one');
// The page's measure of the drawn picture is the play area (12-12, Maticus: gaps at the sides and foot on a PC).
assert.match(src, /else if \(overlayMode && pageRect && !askedAspect\) \{\n\s+const x = Math\.max\(0, Math\.min\(r\.width - 8, pageRect\.x\)\)/);
assert.match(src, /if \(next !== pageAspect \|\| moved\) \{ pageAspect = next; pageRect = rect; size\(\); \}/);
// OBS and other pages: ?fill=1 is the whole source, ?aspect=W:H a fitted shape (12-12).
assert.match(src, /const fillAll = askedQ\.get\('fill'\) === '1';/);
assert.match(src, /const aspect = askedAspect \|\| pageAspect \|\|/);
assert.match(src, /if \(fillAll \|\| gameFills\) box = \{ x: 0, y: 0, w: r\.width, h: r\.height \};/);
{
    const m = /const askedAspect = \(\(\) => \{([\s\S]*?)\n    \}\)\(\);/.exec(src);
    const parse = (v) => new Function('askedQ', `${m[1]}`)({ get: () => v });
    assert.strictEqual(parse('16:9'), 16 / 9); assert.strictEqual(parse('9:16'), 9 / 16); assert.strictEqual(parse('1.6'), 1.6);
    assert.strictEqual(parse('nonsense'), null); assert.strictEqual(parse('100:1'), 4, 'kept between 1:4 and 4:1');
}
console.log('stage overlay look: all checks passed');
