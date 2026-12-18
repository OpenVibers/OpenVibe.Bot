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
        const wanted = ['/try', '/models/adeept.adr036', '/models/phone.camera'];
        const found = new Map();
        for (let i = 0; i < 180 && found.size < wanted.length; i++) {
            await tab(p);
            const f = JSON.parse(await p.evaluate(`(() => { const e = document.activeElement; const s = getComputedStyle(e); const a = getComputedStyle(e, '::after'); return JSON.stringify({ href: e.getAttribute && e.getAttribute('href'), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor, afterOutline: a.outlineStyle, afterWidth: a.outlineWidth, afterColor: a.outlineColor, afterOffset: a.outlineOffset }); })()`));
            if (wanted.includes(f.href) && !found.has(f.href)) found.set(f.href, f);
        }
        for (const href of wanted) assert.ok(found.has(href), `Tab reaches ${href}`);
        for (const [href, f] of found) {
            const direct = f.outline !== 'none' && parseFloat(f.width) >= 2;
            const inset = f.afterOutline !== 'none' && parseFloat(f.afterWidth) >= 2;
            assert.ok(direct || inset, `${href} has a visible focus ring`);
            const ringColor = inset ? f.afterColor : f.color;
            const m = /^rgba?\(\s*\d+[,\s]+\d+[,\s]+\d+(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(String(ringColor).trim());
            assert.ok(m, `${href} reports an rgb focus-ring color (${ringColor})`);
            const alpha = m[1] === undefined ? 1 : Number(m[1]);
            assert.ok(alpha > 0, `${href} has an actually visible focus ring (${ringColor})`);
            if (inset) assert.strictEqual(f.afterOffset, '-2px', `${href} keeps the card's inset ring`);
        }
        await p.close();
        console.log('home-focus-chrome: ok ' + [...found.entries()].map(([href, f]) => `${href} ${f.afterOutline !== 'none' ? f.afterWidth + ' inset ' + f.afterOffset : f.width + ' outline'}`).join(', '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
