'use strict';
// Controllers (12-01, the owner: "a tab for setting up controllers … modular … flight sticks, or all other devices"; a
// flight stick slid where Maticus meant to turn). public/controllers.js knows the kinds of device, their presets, a
// person's own bindings per device, and reads a pad into actions; the panel's gamepad loop drives through it, and the
// embed's ?mode=controllers is the view that sets it up.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const mem = new Map();
    global.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
    const C = require('../public/controllers');
    const btn = (on) => ({ pressed: on });
    const pad = (over = {}) => ({ id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e)', mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => btn(false)), ...over });
    const stick = (over = {}) => ({ id: 'Logitech Extreme 3D pro (Vendor: 046d Product: c215)', mapping: '', axes: [0, 0, 0, 0, 0, 0], buttons: Array.from({ length: 12 }, () => btn(false)), ...over });

    await check('kinds and presets: a gamepad moves on its left stick and turns on its right; a flight stick turns on its roll', () => {
        assert.strictEqual(C.kindOf(pad()), 'gamepad');
        assert.strictEqual(C.kindOf(stick()), 'flightstick');
        assert.strictEqual(C.kindOf({ id: 'Some Wheel', mapping: '' }), 'other');
        const g = C.read(pad({ axes: [0.5, -1, -0.8, 0] }), C.bindingsFor(pad()));
        assert.strictEqual(g.axes.forward, 1, 'stick up is forward');
        assert.ok(g.axes.slide > 0.35 && g.axes.slide < 0.5, 'left stick right slides right (past its deadzone)');
        assert.ok(g.axes.turn < -0.7, 'right stick left turns left');
        const f = C.read(stick({ axes: [0.9, 0, 0, 0, 0, -0.9] }), C.bindingsFor(stick()));
        assert.ok(f.axes.turn > 0.8, 'the flight stick\'s roll turns');
        assert.ok(f.axes.slide < -0.8, 'its twist slides');
    });

    await check('a person\'s own binding per device: invert, deadzone, two buttons as an axis, a button; reset goes back', () => {
        const p = pad();
        const b = { ...C.bindingsFor(p), turn: { type: 'axis', index: 0, invert: true, deadzone: 0.2, curve: 1 }, pan: { type: 'buttons', neg: 14, pos: 15 }, lights: { type: 'button', index: 5 } };
        C.save(p, b);
        assert.strictEqual(C.presetName(p), 'custom');
        const buttons = pad().buttons; buttons[15] = btn(true); buttons[5] = btn(true);
        const r = C.read(pad({ axes: [1, 0, 0, 0], buttons }), C.bindingsFor(p));
        assert.strictEqual(r.axes.turn, -1, 'inverted');
        assert.strictEqual(r.axes.pan, 1, 'the right button of the pair');
        assert.ok(r.pressed.has('lights'));
        assert.strictEqual(C.read(pad({ axes: [0.15, 0, 0, 0] }), C.bindingsFor(p)).axes.turn, 0, 'inside its deadzone');
        assert.strictEqual(C.bindingsFor(stick()).turn.index, 0, 'another device keeps its own');
        C.reset(p);
        assert.strictEqual(C.presetName(p), 'gamepad');
        assert.strictEqual(C.describe({ type: 'axis', index: 2, invert: true }), 'Axis 3, inverted');
    });

    await check('the panel drives through it, and the embed\'s ?mode=controllers is the view that sets it up', async () => {
        const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8');
        assert.match(client, /const OVC = window\.OVControllers \|\| null;[\s\S]{0,200}OVC\.read\(p, mapped\)/);
        assert.match(client, /if \(a === 'lights'\)[\s\S]{0,120}data-headlight-toggle/);
        const t = await boot();
        try {
            const alex = t.network.newUser('alex');
            const { robot } = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum', access_policy: 'crowd' });
            await t.domain.robots.setEmbedPublic(robot.id, true);
            const view = await fetch(`${t.base}/panel/${robot.id}/embed?mode=controllers`);
            assert.strictEqual(view.status, 200);
            const html = await view.text();
            assert.ok(html.includes('id="ov-controllers"') && html.includes('/panel/controllers.js'), 'the view and its script');
            const panelPage = await (await fetch(`${t.base}/panel/${robot.id}/embed`)).text();
            assert.ok(panelPage.indexOf('/panel/controllers.js') > -1 && panelPage.indexOf('/panel/controllers.js') < panelPage.indexOf('/panel/panel.js'), 'the panel loads it before panel.js');
            const js = await fetch(`${t.base}/panel/controllers.js`);
            assert.strictEqual(js.status, 200);
        } finally { await t.close(); }
    });
    done();
})();
