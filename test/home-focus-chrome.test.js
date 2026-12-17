'use strict';
// UI note #2471: the home's Simulated rover, Adeept and A phone links had no visible keyboard focus ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for home-focus-chrome');
const tab = async (p) => {
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await new Promise((r) => setTimeout(r, 20));
};
(async () => {
    const t = await boot({ openre: false });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-focus-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(t.base + '/');
        const wanted = [/Simulated rover/, /Adeept/, /A phone/];
        const found = new Map();
        for (let i = 0; i < 180 && found.size < wanted.length; i++) {
            await tab(p);
            const f = JSON.parse(await p.evaluate(`(() => { const e = document.activeElement; const s = getComputedStyle(e); return JSON.stringify({ text: (e.textContent || '').replace(/\\s+/g, ' ').trim(), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor }); })()`));
            for (const re of wanted) if (re.test(f.text) && !found.has(String(re))) found.set(String(re), f);
        }
        assert.strictEqual(found.size, wanted.length, 'Tab reaches the rover, Adeept and phone links');
        for (const [re, f] of found) {
            assert.notStrictEqual(f.outline, 'none', `${re} has an outline`);
            assert.ok(parseFloat(f.width) >= 2, `${re} outline ${f.width}`);
        }
        await p.close();
        console.log('home-focus-chrome: ok ' + [...found.entries()].map(([re, f]) => `${re} ${f.width} ${f.color}`).join(', '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
