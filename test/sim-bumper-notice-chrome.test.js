'use strict';
// Public simulated status presentation only: no rover, controller, device, media or network socket.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { renderWidget, panelScripts } = require('../server/web/render');
const profile = { id: 'fixture', mapping: { driver: 'sim' }, widgets: [{ type: 'camera' }] };
const draw = (p) => renderWidget({ type: 'camera' }, { profile: p });
const widget = draw(profile);
assert.match(widget, /data-sim-bumper-notice[^>]*role="status"/, 'simulated panel has an accessible status place');
assert.doesNotMatch(draw({ widgets: [{ type: 'camera' }] }), /data-sim-bumper-notice/, 'ordinary camera has no simulator notice');
assert.ok(panelScripts(profile).includes('/panel/sim-bumper-notice.js'));
assert.ok(!panelScripts({}).includes('/panel/sim-bumper-notice.js'));
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required for simulator status presentation');
    console.log('sim-bumper-notice: skipped (no Chrome)');
    process.exit(0);
}
const publicDir = path.join(__dirname, '..', 'public');
const html = `<!doctype html><html class="embed-page" data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/panel.css"><script defer src="/sim-bumper-notice.js"></script></head><body><main><button id="fixture-focus">A separate control</button>${widget}</main></body></html>`;
const seen = [];
const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'; media-src 'none'; frame-src 'none'; form-action 'none'");
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(html); }
    if (req.url === '/panel.css' || req.url === '/sim-bumper-notice.js') { res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'application/javascript'); return res.end(fs.readFileSync(path.join(publicDir, req.url.slice(1)))); }
    res.writeHead(404); res.end();
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900, block: ['https://*', 'http://openvibe.*'] });
            try {
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await p.goto(`http://127.0.0.1:${server.address().port}/`);
                const read = () => p.evaluate(`(()=>{const e=document.querySelector('[data-sim-bumper-notice]');return {text:e.textContent,role:e.getAttribute('role'),height:e.getBoundingClientRect().height,overflow:document.documentElement.scrollWidth-innerWidth,focused:document.activeElement.id}})()`);
                const emit = (state) => p.evaluate(`dispatchEvent(new CustomEvent('ov-bot-state',{detail:${JSON.stringify(state)}}))`);
                await p.evaluate('document.getElementById("fixture-focus").focus()');
                assert.equal((await read()).text, '');
                await emit({ online: true, telemetry: { sim: { bumped: false } } });
                assert.equal((await read()).text, '');
                await emit({ online: true, telemetry: { sim: { bumped: true } } });
                await emit({ online: true, telemetry: { sim: { bumped: false } } });
                const pulse = await read();
                assert.match(pulse.text, /Simulator: drive stopped by the bumper/);
                assert.equal(pulse.role, 'status');
                assert.ok(pulse.height > 0 && pulse.overflow <= 1);
                assert.equal(pulse.focused, 'fixture-focus');
                await pause(700);
                assert.match((await read()).text, /bumper/, 'a short reported pulse remains readable');
                await h.eventually(async () => assert.equal((await read()).text, ''), { timeout: 5000 });
                await emit({ online: true, telemetry: { sim: { bumped: 'true' } } });
                assert.equal((await read()).text, '', 'unknown value is not a collision');
                await emit({ online: true, telemetry: { sim: { bumped: true } } });
                assert.match((await read()).text, /bumper/);
                await emit({ online: false });
                assert.equal((await read()).text, '', 'offline does not keep a stale simulated notice');
                console.log(`sim bumper notice: ${width} ${theme} accessible, short pulse held, clear, no overflow`);
            } finally { await p.close(); }
        }
        assert.ok(seen.every(u => ['/', '/panel.css', '/sim-bumper-notice.js'].includes(u)), JSON.stringify(seen));
    } finally { await browser.close(); server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
