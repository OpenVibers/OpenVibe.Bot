'use strict';
// A sprite sheet from a green-screen clip (public/stage-sprites.js; Maticus, 12-03: "I have green-screen MP4 loops of
// the shrimp"): the keying, the screen found in the corners and the crop to what every frame shows, on RGBA bytes.
// The browser half (frames from a video or GIF, the sheet, the upload) is shot on the real Stage page.
const assert = require('assert');
const { check, done } = require('./helpers/app');
const S = require('../public/stage-sprites');

const frame = (w, h, fill) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set([...fill, 255], i * 4); return d; };
const paint = (d, w, x0, y0, x1, y1, c) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) d.set([...c, 255], (y * w + x) * 4); };

(async () => {
    await check('the screen goes clear, the subject stays as it was, an edge goes part clear with its green taken off', () => {
        const d = new Uint8ClampedArray([0, 177, 64, 255, 220, 60, 50, 255, 60, 150, 70, 255, 20, 140, 60, 255, 30, 90, 200, 255]);
        S.keyPixels(d, [0, 177, 64]);
        const px = (i) => [...d.slice(i * 4, i * 4 + 4)];
        assert.strictEqual(px(0)[3], 0, 'the screen');
        assert.deepStrictEqual(px(1), [220, 60, 50, 255], 'a red shrimp, untouched');
        assert.ok(px(2)[3] > 0 && px(2)[3] < 255 && px(2)[1] < 150, `an edge: ${px(2)}`);
        assert.strictEqual(px(3)[3], 0, 'the screen in shadow');
        assert.deepStrictEqual(px(4), [30, 90, 200, 255], 'blue is not green');
    });

    await check('no screen (art with its own transparency): nothing changes', () => {
        const d = new Uint8ClampedArray([0, 177, 64, 128]);
        assert.strictEqual(S.keyPixels(d, null), 0);
        assert.deepStrictEqual([...d], [0, 177, 64, 128]);
    });

    await check('the screen\'s colour is found in the corners, whatever the subject in the middle', () => {
        const d = frame(40, 30, [10, 170, 70]);
        paint(d, 40, 10, 8, 30, 22, [220, 60, 50]);
        assert.deepStrictEqual(S.cornerColor(d, 40, 30), [10, 170, 70]);
        const blue = frame(40, 30, [0, 71, 187]);
        assert.deepStrictEqual(S.cornerColor(blue, 40, 30), [0, 71, 187]);
    });

    await check('every frame is cropped to what all of them show (a shrimp that moves keeps its moves), two pixels spare', () => {
        const a = frame(40, 30, [0, 177, 64]); paint(a, 40, 10, 10, 20, 16, [220, 60, 50]);
        const b = frame(40, 30, [0, 177, 64]); paint(b, 40, 14, 12, 26, 18, [220, 60, 50]);
        S.keyPixels(a, [0, 177, 64]);
        S.keyPixels(b, [0, 177, 64]);
        assert.deepStrictEqual(S.boundsOf([a, b], 40, 30), { x: 8, y: 8, w: 20, h: 12 });
        const empty = frame(8, 8, [0, 177, 64]); S.keyPixels(empty, [0, 177, 64]);
        assert.strictEqual(S.boundsOf([empty], 8, 8), null, 'nothing left: said, not an empty sheet');
    });

    await check('keep it in place: each frame centred on what it shows, one size for all (a shrimp that swam up does not drift in its sprite)', () => {
        const a = frame(40, 30, [0, 177, 64]); paint(a, 40, 10, 10, 20, 16, [220, 60, 50]);
        const b = frame(40, 30, [0, 177, 64]); paint(b, 40, 14, 12, 26, 18, [220, 60, 50]);
        S.keyPixels(a, [0, 177, 64]);
        S.keyPixels(b, [0, 177, 64]);
        const st = S.steadyBoxes([a, b], 40, 30);
        assert.deepStrictEqual(st.size, { w: 18, h: 12 }, 'the widest reach from a centre, three pixels spare');
        assert.deepStrictEqual(st.at, [{ x: 6, y: 7 }, { x: 11, y: 9 }], 'each box moves with its frame\'s subject');
        const empty = frame(8, 8, [0, 177, 64]); S.keyPixels(empty, [0, 177, 64]);
        assert.strictEqual(S.steadyBoxes([empty], 8, 8), null);
    });
    done();
})();
