'use strict';
// The controls over a stream keep their places and their look (Maticus, 2026-11-11: "the on screen controls look
// janky all of the sudden… shows only the top left corner of the virtual joystick. the previous size and position was
// perfect"). Two rules broke them: the locked-control badge made the overlay's stick and slider position: relative
// (#391), which dropped them from their corners to the frame's top; and Controls v2 (#393) styled every #panel stick,
// the overlay's too, at the full panel's size inside its 132 px box. The badge's lock was also a data: image, which the
// panel pages' default-src 'self' refuses (a bare blue dot).
//   node test/overlay-controls-css.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));

// 1. Nothing outside the overlay's own placement rules gives its stick or slider a position.
const placed = rules.filter((r) => /\.bot-(stick|slider)\b(?![\w-])/.test(r.sel) && /(^|;)\s*position\s*:/.test(r.body));
for (const r of placed) {
    const value = (r.body.match(/position\s*:\s*([a-z]+)/) || [])[1];
    assert.ok(['absolute', 'static'].includes(value), `the overlay's stick and slider stay placed: "${r.sel}" sets position: ${value}`);
}

// 2. Controls v2 is the full panel's: every #panel selector after its heading leaves the overlay and the one row out.
const v2 = css.slice(css.indexOf('/* ── Controls v2'));
assert.ok(v2.length > 100, 'the Controls v2 block is there');
const v2rules = [...v2.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*\}/g)].map((m) => m[1]);
const loose = v2rules.flatMap((sel) => sel.split(',')).map((s) => s.trim()).filter((s) => /#panel(?!:not\(\.bot-surface\))/.test(s));
assert.deepStrictEqual(loose, [], 'Controls v2 selectors are scoped to #panel:not(.bot-surface)');
assert.ok(/\.bot-surface \.stick-dirs\s*\{\s*display:\s*none/.test(css), 'the overlay stick draws its dots, not the v2 marks');

// 3. No data: images: the panel pages run under default-src 'self'.
assert.ok(!/url\(\s*["']?data:/.test(css), 'no data: URL in panel.css (default-src \'self\' refuses it)');
// A locked control: no badge (12-02, of the small lock: "wtf is this icon") and no "Tap to drive" chip (12-05: "remove");
// it is a little dimmer and the Drive button says what to do.
assert.ok(!/content: "Tap to drive"/.test(css) && !css.includes('url("/panel/lock.svg")'), 'no badge or chip on a locked stick');

// 4. No custom property is defined from itself (`--danger: var(--danger, …)` is a cycle: the value is dropped, and every
//    red in the overlay drew transparent, the robot pill's offline dot included).
const cyclic = [...css.matchAll(/(--[a-z0-9-]+)\s*:\s*var\(\s*(--[a-z0-9-]+)/g)].filter((m) => m[1] === m[2]).map((m) => m[1]);
assert.deepStrictEqual(cyclic, [], 'no custom property is defined from itself');

console.log('overlay controls css: all checks passed');

// Drive sits beside the ••• (12-01, Maticus: on a desktop-tall frame ••• covered it), at every frame height.
{
    const cssAll = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'panel.css'), 'utf8');
    const rule = /\n\.bot-drive \{[^}]*\}/.exec(cssAll);
    if (!rule || !/right: calc\(16px \+ 44px \+ 8px \+ env\(safe-area-inset-right\)\)/.test(rule[0])) throw new Error('Drive must sit left of the 44 px ••• at the top right');
}

// 4. The owner, 2026-12-02: "the on video controls are all fucked up". The slide buttons over the stream sit beside the
//    stick, out of its grid (as a second grid row they stretched it into an oval and pushed themselves off the frame),
//    and a watcher sees one lock badge on it, not two (the frame's and the stick's inside it).
{
    const slide = rules.find((r) => r.sel === '.bot-stick .drive-pad > .pad--slide');
    assert.ok(slide && /position:\s*absolute/.test(slide.body) && /left:\s*calc\(100% \+ 8px\)/.test(slide.body), 'the slide buttons sit beside the overlay stick');
    const dim = rules.find((r) => r.sel.includes('[data-role="watcher"]') && r.sel.includes('.bot-stick') && /opacity:\s*0\.82/.test(r.body));
    assert.ok(dim && dim.sel.includes(':not(.bot-stick .stick)'), 'a locked stick is dimmed once (the overlay stick, not its inner stick too)');
    assert.ok(!/stick-mode/.test(css), 'the Turn/Slide button is gone, and its rules with it');
}
