'use strict';
// UI note #2471: the home's Simulated rover, Adeept and A phone links had no visible keyboard focus ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for home-focus-chrome');
const INFO = `(() => { const e = document.activeElement; const s = getComputedStyle(e); const a = getComputedStyle(e, '::after'); return JSON.stringify({ key: e.tagName + '|' + (e.getAttribute && e.getAttribute('href') || '') + '|' + (e.getAttribute && e.getAttribute('aria-label') || '') + '|' + (e.id || '') + '|' + (e.textContent || '').trim().slice(0, 60), href: e.getAttribute && e.getAttribute('href'), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor, afterOutline: a.outlineStyle, afterWidth: a.outlineWidth, afterColor: a.outlineColor, afterOffset: a.outlineOffset }); })()`;
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-focus-'));
    // Chrome starts while the server boots: the two are independent and each pays its own startup.
    const browserPromise = h.launch({ tmpDir: tmp });
    browserPromise.catch(() => {});
    let t = null;
    let browser = null;
    try {
        t = await boot({ openre: false });
        browser = await browserPromise;
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        // Readiness below is the tab walk itself, so the navigation only needs to be loaded, not quiet for 600 ms.
        await p.goto(t.base + '/', { quietMs: 200 });
        const wanted = ['/try', '/models/adeept.adr036', '/models/phone.camera'];
        const found = new Map();
        let tabsSent = 0;
        const tabOnce = async () => {
            tabsSent++;
            await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
        };
        const info = async () => JSON.parse(await p.evaluate(INFO));
        // Continuous keyboard walk from page load: no focus jumps. Each real Tab press advances one step
        // and every target the active element lands on is recorded, so a keyboard trap earlier on the page
        // cannot be bypassed and still let the test report the links as reachable. Short settle only when
        // focus has not visibly moved yet; one evaluation per press.
        let lastKey = '';
        let stalled = 0;
        for (let guard = 0; guard < 180 && tabsSent < 180 && found.size < wanted.length; guard++) {
            await tabOnce();
            let f = await info();
            if (f.key === lastKey) {
                await new Promise((r) => setTimeout(r, 20));
                f = await info();
            }
            if (f.key === lastKey) stalled += 1; else stalled = 0;
            lastKey = f.key;
            if (f.href && wanted.includes(f.href) && !found.has(f.href)) {
                // Let the focus styles paint on the element Chrome itself focused, then measure its ring.
                await new Promise((r) => setTimeout(r, 30));
                const measured = await info();
                found.set(f.href, measured.href === f.href ? measured : f);
            }
            if (stalled >= 5) break;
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
    } finally {
        if (!browser) try { browser = await browserPromise; } catch { /* launch failed; nothing to close */ }
        if (browser) await browser.close().catch(() => {});
        if (t) await t.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
