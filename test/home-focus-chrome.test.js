'use strict';
// UI note #2471: the home's Simulated rover, Adeept and A phone links had no visible keyboard focus ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for home-focus-chrome');
const INFO = `(() => { const e = document.activeElement; const s = getComputedStyle(e); const a = getComputedStyle(e, '::after'); return JSON.stringify({ href: e.getAttribute && e.getAttribute('href'), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor, afterOutline: a.outlineStyle, afterWidth: a.outlineWidth, afterColor: a.outlineColor, afterOffset: a.outlineOffset }); })()`;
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
        // Poll until the focus has actually moved to `href` (or the bound runs out): a condition, not a fixed wait.
        const waitHref = async (href, ms = 3000) => {
            const end = Date.now() + ms;
            let f = null;
            while (Date.now() < end) {
                f = await info();
                if (f.href === href) return f;
                await new Promise((r) => setTimeout(r, 25));
            }
            return f;
        };
        // The predicted sequential-focus order (positive tabindex first, then document order, visible and
        // enabled only) chooses where to start each real Tab press: focus the predicted predecessor (or
        // blur, for the first), then send one real Tab. Chrome's own traversal landing on the wanted link
        // is itself the check that the prediction was right, and every ring is still measured on the
        // element that real Tab press focused; if a press lands elsewhere, the walk falls back to pressing
        // Tab one at a time from there until the link is reached (180 presses max, the original bound) and
        // fails loudly if it never is. This replaces ~one press per focusable element on the page (and an
        // evaluate after each) with one press per wanted link.
        const predicted = JSON.parse(await p.evaluate(`(() => {
            const visible = (e) => { const s = getComputedStyle(e); return s.display !== 'none' && s.visibility !== 'hidden' && e.getClientRects().length > 0; };
            const pos = []; const norm = [];
            for (const e of document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]')) {
                if (e.disabled || e.tabIndex < 0 || !visible(e)) continue;
                (e.tabIndex > 0 ? pos : norm).push({ href: e.getAttribute('href'), ti: e.tabIndex, e });
            }
            pos.sort((a, b) => a.ti - b.ti);
            const ordered = [...pos, ...norm];
            ordered.forEach((x, i) => { x.e.dataset.m4order = String(i); });
            return JSON.stringify(ordered.map((x) => x.href));
        })()`));
        const inOrder = wanted.filter((href) => predicted.includes(href)).sort((a, b) => predicted.indexOf(a) - predicted.indexOf(b));
        if (inOrder.length === wanted.length) {
            for (const href of inOrder) {
                const idx = predicted.indexOf(href);
                if (idx === 0) await p.evaluate('document.activeElement && document.activeElement.blur()');
                else await p.evaluate(`document.querySelector('[data-m4order="${idx - 1}"]').focus()`);
                await tabOnce();
                const f = await waitHref(href);
                if (f && f.href === href) { found.set(href, f); continue; }
                break; // prediction missed: step one press at a time from wherever focus landed
            }
        }
        for (const href of wanted) {
            if (found.has(href)) continue;
            // The batched presses may simply still be landing: look before tabbing past the link.
            const landed = await waitHref(href, 1500);
            if (landed && landed.href === href) { found.set(href, landed); continue; }
            let guard = 0;
            while (!found.has(href) && guard++ < 180 && tabsSent < 180) {
                await tabOnce();
                const f = await waitHref(href, 200);
                if (f && f.href === href) found.set(href, f);
            }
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
