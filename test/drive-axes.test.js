'use strict';

// What the drive axes mean (server/drive-axes.js): the joystick, keys, gamepad, direction buttons and routines all ask it.
const assert = require('assert');
const { check, done } = require('./helpers/app');
const { driveMap, stickOf } = require('../server/drive-axes');
const { loadProfiles } = require('../server/profiles');

(async () => {
    await check('a differential drive: throttle forward, steer + right', () => {
        assert.deepStrictEqual(driveMap({ throttle: [-1, 1], steer: [-1, 1] }), { fwd: 'throttle', turn: 'steer', turnRight: 1, slide: null, slideRight: 0 });
        assert.deepStrictEqual(stickOf({ throttle: [-1, 1], steer: [-1, 1] }), { x: 'steer', y: 'throttle' });
    });
    await check('a mecanum or omni drive: x forward, y + left, rotation + counter-clockwise (ROS REP 103)', () => {
        const axes = { x: [-1, 1], y: [-1, 1], rotation: [-1, 1] };
        assert.deepStrictEqual(driveMap(axes), { fwd: 'x', turn: 'rotation', turnRight: -1, slide: 'y', slideRight: -1 });
        // Up is forward, right is a right turn; the Turn/Slide button swaps right for a slide right.
        assert.deepStrictEqual(stickOf(axes), { x: 'rotation', y: 'x', flip: ['rotation', 'y'], slide: 'y' });
    });
    await check('every shipped profile with a drive gets a stick whose up is forward', () => {
        for (const p of loadProfiles().values()) {
            const axes = p.commands && p.commands.drive && p.commands.drive.axes;
            if (!axes) continue;
            const s = stickOf(axes);
            assert.ok(s && ['throttle', 'x'].includes(s.y), p.id);
            assert.ok(['steer', 'rotation'].includes(s.x), p.id);
        }
    });
    done();
})();
