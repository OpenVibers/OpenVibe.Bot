'use strict';
/**
 * The Stage page's switch (public/stage-editor.js toggle(), beside each game and element) drew as a circle with its knob
 * in the top corner (12-31, 900 px in Firefox): the page's own `button { min-height: var(--tap) }` (44 px) beat the
 * switch's 28 px height, so the track that was the button grew to 48 x 44. The button stays the 44 px target and the
 * 48 x 28 track is drawn inside it, centred, with the knob centred on it.
 *
 *   node test/stage-switch-shape.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { check, done } = require('./helpers/app');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
const rule = (selector) => {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(`(?:^|\\n)${esc} \\{([^}]*)\\}`));
    assert.ok(m, `no rule for ${selector}`);
    return m[1];
};

(async () => {
    await check('the page asks every button for a 44 px target, which is why the track cannot be the button', () => {
        assert.match(rule('button, .button, input, select'), /min-height: var\(--tap\)/);
    });

    await check('the switch is the 44 px target and draws no track of its own', () => {
        const sw = rule('.se-switch');
        assert.match(sw, /height: var\(--tap, 44px\)/);
        assert.match(sw, /width: 48px/);
        assert.match(sw, /background: transparent/);
    });

    await check('its 28 px track and 22 px knob sit centred inside it, and the track lights when on', () => {
        const track = rule('.se-switch::before');
        assert.match(track, /top: 50%/);
        assert.match(track, /height: 28px; margin-top: -14px/);
        assert.match(track, /background: var\(--line\)/);
        const knob = rule('.se-switch .se-knob');
        assert.match(knob, /top: 50%/);
        assert.match(knob, /height: 22px; margin-top: -11px/);
        assert.match(rule('.se-switch[aria-checked="true"]::before'), /background: var\(--fill-accent, var\(--accent\)\)/);
        assert.match(rule('.se-switch[aria-checked="true"] .se-knob'), /translateX\(20px\)/);
        assert.match(css, /html\[data-ov-motion="off"\] \.se-switch::before, html\[data-ov-motion="off"\] \.se-switch \.se-knob \{ transition: none; \}/);
    });

    done();
})();
