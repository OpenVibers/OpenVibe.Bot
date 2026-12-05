'use strict';
// The look pad, clicked (the owner, 2026-12-05, on the Adeept: "a quarter of the time you click a spot on the controls
// … it doesn't actually go there, or it … kind of goes there and then … wiggles around in that spot and gets stuck").
// In a real headless Chrome, against the Adeept mecanum panel and a stand-in for /control that records every frame:
//   - a click sends that spot for pan and tilt at once, not a small first step of a two-second glide;
//   - a second click on the same spot (a mouse, quickly) is that spot again, never "double tap: centre";
//   - a finger's double tap on one spot still centres;
//   - clicking somewhere else on the page right after (the window loses focus) still sends the chosen spot;
//   - a drag sends its newest spot at most every 80 ms and always its last one;
//   - Bot's look frame with an older spot, just after a click, does not pull the dot back; later ones are drawn.
// Skipped (exit 0) without Chrome or Playwright, or with OV_SKIP_BROWSER=1.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { loadProfiles } = require('../server/profiles');
const { renderPanel, page, panelScripts } = require('../server/web/render');

let chromium;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && fs.existsSync(p));
if (process.env.OV_SKIP_BROWSER === '1' || !chromium || !CHROME) { console.log('look-pad-click-chrome: skipped (no Chrome or Playwright)'); process.exit(0); }

const profile = loadProfiles().get('adeept.adr036.mecanum');
const robot = { id: 'rob_test', name: 'Adeept', profile_id: 'adeept.adr036.mecanum', online: true };
const allowed = ['drive', 'actuator'];
const body = renderPanel({ robot, profile, role: 'operator', allowed_commands: allowed });
const html = /panel\.js/.test(body) ? body : page('Adeept', body, { scripts: panelScripts(profile) });
const FAKE_WS = `<script>
window.__sent = []; window.__sockets = [];
window.WebSocket = class { constructor() { this.readyState = 0; window.__sockets.push(this);
  setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 5); }
  send(t) { const m = JSON.parse(t); if (m.type === 'join') setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ type: 'joined', role: 'operator', allowed_commands: ${JSON.stringify(allowed)}, state: { online: true }, look: { pan: 0, tilt: 0 } }) }), 5);
    else window.__sent.push({ at: performance.now(), ...m }); }
  close() { this.readyState = 3; this.onclose && this.onclose({ code: 1006, reason: '' }); } addEventListener() {} removeEventListener() {} };
window.__frame = (m) => { const s = window.__sockets[window.__sockets.length - 1]; s.onmessage && s.onmessage({ data: JSON.stringify(m) }); };
</script>`;
const root = path.join(__dirname, '..', 'public');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html.replace('<head>', '<head>' + FAKE_WS)); }
    const f = u.startsWith('/panel/') ? path.join(root, u.slice('/panel/'.length)) : null;
    if (f && fs.existsSync(f)) { res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(f)); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await chromium.launch({ executablePath: CHROME });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const looks = (pg) => pg.evaluate(() => window.__sent.filter((m) => m.type === 'command' && m.kind === 'actuator' && m.value && /^(pan|tilt)$/.test(m.value.name)).map((m) => ({ at: m.at, name: m.value.name, v: m.value.value })));
    const PAD = '.look-pad[data-look-stick]';
    try {
        const open = async (opts = {}) => {
            const ctx = await browser.newContext(opts);
            const pg = await ctx.newPage();
            await pg.goto(base);
            await pg.waitForFunction((sel) => { const p = document.querySelector(sel); return p && p.getAttribute('aria-disabled') !== 'true'; }, PAD, { timeout: 4000 });
            await pg.locator(PAD).first().scrollIntoViewIfNeeded();
            await pg.evaluate(() => { window.__sent.length = 0; });
            const box = await pg.locator(PAD).first().boundingBox();
            // A spot as a share of the pad's reach (-1..1, right and up), in page pixels: the dot's centre stays 14 % inside.
            const at = (ux, uy) => ({ x: box.x + box.width * (0.5 + ux * 0.36), y: box.y + box.height * (0.5 - uy * 0.36) });
            return { ctx, pg, at };
        };
        // A click sends that spot at once, both axes.
        let { ctx, pg, at } = await open({ viewport: { width: 1280, height: 1400 } });
        let p = at(0.8, -0.6);
        await pg.evaluate((sel) => { window.__downAt = null; document.querySelector(sel).addEventListener('pointerdown', () => { if (window.__downAt == null) window.__downAt = performance.now(); }, { capture: true }); }, PAD);
        await pg.mouse.click(p.x, p.y);
        await wait(40);
        let sent = await looks(pg);
        const pan = sent.find((m) => m.name === 'pan'), tilt = sent.find((m) => m.name === 'tilt');
        assert.ok(pan && tilt, `both axes are sent (${JSON.stringify(sent)})`);
        const t0 = await pg.evaluate(() => window.__downAt);
        assert.ok(pan.at - t0 < 20, `at once (${Math.round(pan.at - t0)} ms after the press)`);
        assert.ok(pan.v > 0.6 && tilt.v < -0.4, `the clicked spot itself, not a first small step (pan ${pan.v}, tilt ${tilt.v})`);
        // A second click on the same spot, quickly, with a mouse: still that spot, never the centre.
        await pg.mouse.click(p.x, p.y); await wait(200);
        sent = await looks(pg);
        assert.ok(!sent.some((m) => m.v === 0), `a quick second click does not centre the head (${sent.map((m) => m.name + ' ' + m.v).join(', ')})`);
        // Bot's frame with the older spot (the centre) right after the click: the dot stays on the click.
        const dotAt = () => pg.evaluate((sel) => document.querySelector(sel + ' [data-knob]').style.transform, PAD);
        const before = await dotAt();
        await pg.evaluate(() => window.__frame({ type: 'look', look: { pan: 0, tilt: 0 } }));
        assert.strictEqual(await dotAt(), before, 'a stale look frame just after a click does not pull the dot back');
        await wait(4100);   // LOOK_LOCAL_MS: before it, Bot's frames move only the camera ring
        await pg.evaluate(() => window.__frame({ type: 'look', look: { pan: 0.25, tilt: 0.1 } }));
        assert.notStrictEqual(await dotAt(), before, 'a look frame later (another viewer moved it) is drawn');
        // Clicking a spot and then elsewhere on the page at once (the window loses focus): the spot still goes.
        await pg.evaluate(() => { window.__sent.length = 0; });
        await pg.mouse.click(at(-0.7, 0.5).x, at(-0.7, 0.5).y);
        await pg.mouse.click(at(-0.2, 0.5).x, at(-0.2, 0.5).y);   // inside the throttle window: waits for its turn
        await pg.evaluate(() => window.dispatchEvent(new Event('blur')));
        await wait(150);
        sent = await looks(pg);
        const lastPan = sent.filter((m) => m.name === 'pan').pop();
        assert.ok(lastPan && lastPan.v < -0.1 && lastPan.v > -0.35, `the spot chosen just before the blur is sent (${sent.map((m) => m.name + ' ' + m.v).join(', ')})`);
        // A drag: at most one spot every ~80 ms, and the last one always.
        await pg.evaluate(() => { window.__sent.length = 0; });
        const a = at(-0.8, 0), b = at(0.8, 0);
        await pg.mouse.move(a.x, a.y); await pg.mouse.down();
        for (let i = 1; i <= 30; i++) { await pg.mouse.move(a.x + (b.x - a.x) * i / 30, a.y); await wait(10); }
        await pg.mouse.up(); await wait(150);
        const pans = (await looks(pg)).filter((m) => m.name === 'pan');
        const gaps = pans.slice(1).map((m, i) => m.at - pans[i].at);
        assert.ok(gaps.every((g) => g >= 70), `a drag sends at most every ~80 ms (${gaps.map(Math.round).join(' ')})`);
        assert.ok(pans[pans.length - 1].v > 0.7, `and its last spot (${pans[pans.length - 1].v})`);
        // A click past a corner (12-05, the owner's screenshots: the dot hung out of the pad): the whole dot stays inside.
        for (const [ux, uy] of [[-1.4, 1.4], [1.4, -1.4], [-1.4, -1.4]]) {
            const c = at(ux, uy);
            await pg.mouse.click(c.x, c.y); await wait(200);
            const box = await pg.evaluate((sel) => { const p = document.querySelector(sel).getBoundingClientRect(); const d = document.querySelector(sel + ' [data-knob]').getBoundingClientRect(); return { p: [p.left, p.top, p.right, p.bottom], d: [d.left, d.top, d.right, d.bottom] }; }, PAD);
            assert.ok(box.d[0] >= box.p[0] && box.d[1] >= box.p[1] && box.d[2] <= box.p[2] && box.d[3] <= box.p[3], `the dot stays inside the pad at (${ux}, ${uy}): ${JSON.stringify(box)}`);
        }
        await ctx.close();
        // A finger's double tap on one spot centres.
        ({ ctx, pg, at } = await open({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } }));
        p = at(0.6, 0.6);
        await pg.touchscreen.tap(p.x, p.y); await wait(60); await pg.touchscreen.tap(p.x, p.y); await wait(150);
        sent = await looks(pg);
        assert.ok(sent.some((m) => m.name === 'pan' && m.v === 0) && sent.some((m) => m.name === 'tilt' && m.v === 0), `a finger's double tap centres (${sent.map((m) => m.name + ' ' + m.v).join(', ')})`);
        await ctx.close();
        console.log('look-pad-click-chrome: a click sends its spot at once, a quick second click never centres, a finger double tap does, a blur keeps the chosen spot, a drag sends every ~80 ms and its last spot, a stale look frame does not pull the dot back: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
