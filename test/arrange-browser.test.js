'use strict';
// The Arrange editor on the real panel, in headless Chrome (make your own controls, stage 2): the panel is drawn
// with its parts, Arrange loads openvibe-shared/ov-arrange.js only when pressed, the palette adds the optional Stop,
// Stop moves on the grid, Save posts the layout to the panel's own route, and Ask OpenVibe previews a suggestion
// before Keep. No robot and no Network: the page is rendered by renderPanel and the two arrange endpoints answer
// with a stub. Skipped without Chrome.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const render = require('../server/web/render');
const surface = require('../server/web/surface');
const { readSharedLayout } = require('../server/web/layouts');
const profile = require('../server/profiles/looi.json');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('arrange-browser: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const sharedRoot = path.dirname(require.resolve('openvibe-shared/package.json'));
const catalog = surface.controlsCatalog(profile);
const defaults = surface.defaultLayout(catalog, 'phone');
const allowed = Object.keys(profile.commands);
const robot = { id: 'r1', name: 'Looi', profile_id: profile.id, access_policy: 'private' };
const pageHtml = render.renderPanel({
    robot, profile, role: 'owner', allowed_commands: allowed,
    arrange: {
        catalog, parts: surface.partsOf(profile), layout: defaults, device: 'phone', signedIn: true, layoutSource: 'default',
        gallery: 'https://network.example/layouts?surface=bot.controls', openShared: '/panel/r1/arrange/open-shared',
        src: '/shared/ov-arrange.js', save: '/panel/r1/arrange', suggest: '/panel/r1/arrange/suggest', share: '/panel/r1/arrange/share',
    },
});
const calls = { save: null, suggest: null, hold: null };
// The public layouts the stub Network has, by link token: a = battery hidden, b = battery moved to row 6,
// h = the hidden Stop in the stick's cells (the SDK allows it: a hidden part covers nothing), x = gone.
const shared = (token) => {
    if (token === 'x'.repeat(32)) return null;
    const layout = structuredClone(defaults), part = (id) => layout.parts.find(p => p.id === id);
    if (token === 'b'.repeat(32)) part('battery').place = { ...part('battery').place, y: 6 };
    else if (token === 'h'.repeat(32)) part('stop').place = { ...part('stick').place };
    else part('battery').visible = false;
    return layout;
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST' && u.pathname === '/panel/r1/arrange/open-shared') {
        let text = ''; req.on('data', c => { text += c; });
        req.on('end', async () => {
            const { link, device } = JSON.parse(text);
            const layout = shared(link.slice(-32));
            const fetchImpl = async () => layout ? { ok: true, status: 200, json: async () => ({ layout }) } : { ok: false, status: 404 };
            try {
                const parts = await readSharedLayout({ config: { network: { url: 'https://network.example' } }, catalog, device, link, fetchImpl });
                res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ parts }));
            } catch (e) {
                res.writeHead(422, { 'content-type': 'application/json' }); res.end(JSON.stringify({ detail: e.message }));
            }
        });
        return;
    }
    if (req.method === 'POST' && (u.pathname === '/panel/r1/arrange' || u.pathname === '/panel/r1/arrange/suggest')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const got = JSON.parse(body || '{}');
            res.writeHead(200, { 'content-type': 'application/json' });
            if (u.pathname.endsWith('/suggest')) {
                calls.suggest = got;
                const layout = JSON.parse(JSON.stringify(defaults));
                const stop = layout.parts.find((p) => p.id === 'stop');
                stop.place = { x: 0, y: 0, w: 2, h: 2 };
                const stick = layout.parts.find((p) => p.id === 'stick');
                stick.place = { x: 2, y: 0, w: 2, h: 2 };
                return res.end(JSON.stringify({ ok: true, layout, summary: 'Stop is first, beside the stick.', reasons: [] }));
            }
            calls.save = got;
            if (calls.hold) return calls.hold.push(() => res.end('{"ok":true}'));
            return res.end('{"ok":true}');
        });
        return;
    }
    if (u.pathname === '/panel/r1') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(pageHtml); }
    if (u.pathname.startsWith('/panel/')) {
        const file = path.join(__dirname, '..', 'public', u.pathname.slice('/panel/'.length));
        if (fs.existsSync(file)) { res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(file)); }
    }
    if (u.pathname.startsWith('/shared/')) {
        const file = path.join(sharedRoot, u.pathname.slice('/shared/'.length));
        if (fs.existsSync(file) && fs.statSync(file).isFile()) { res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(file)); }
    }
    res.writeHead(404); res.end('no');
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-arrange-bot-'));
    const browser = await h.launch({ tmpDir });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 800 });
        await p.goto(base + '/panel/r1', { quietMs: 150, maxMs: 8000 });
        const until = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { const v = await p.evaluate(expr); if (v) return v; await wait(50); } return false; };
        const evalv = (expr) => p.evaluate(expr);
        assert.ok(await until(`!!document.querySelector('[data-arrange]')`), 'the Arrange button is there');
        assert.ok(await evalv(`!window.OVArrange`), 'the editor is not loaded before Arrange is pressed');
        await evalv(`document.querySelector('[data-arrange]').click()`);
        assert.ok(await until(`!!window.OVArrange && !!window.ovArrange`), 'Arrange loads the editor and opens it');
        if (!await until(`!!document.querySelector('[data-ov-custom]')`)) console.log('DEBUG', await evalv(`JSON.stringify({custom: !!document.querySelector('[data-ov-custom]'), surfaces: [...document.querySelectorAll('[data-ov-surface]')].map(e=>e.className+':'+e.getAttribute('data-ov-custom')), bar: !!document.querySelector('.ov-arrange-bar'), status: document.querySelector('.ov-arrange-status') && document.querySelector('.ov-arrange-status').textContent, err: window.__err})`));
        assert.ok(await until(`!!document.querySelector('[data-ov-custom]')`), 'the editor applies the layout to the real surface');
        // The real sheet exposes the filtered gallery and previews a public layout without saving.
        const linkTools = '.bot-layout-links';
        await evalv(`document.querySelector('${linkTools} summary').focus()`);
        assert.equal(await evalv('document.activeElement.tagName'), 'SUMMARY');
        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        assert.ok(await until(`document.querySelector('${linkTools}').open`), 'keyboard opens layout choices');
        const point = await evalv(`(() => {const r=document.querySelector('${linkTools} summary').getBoundingClientRect();return {x:r.x+20,y:r.y+r.height/2}})()`);
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert.ok(await until(`!document.querySelector('${linkTools}').open`), 'touch closes layout choices');
        for (const width of [390, 1280]) {
            await p.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 700 });
            for (const mode of ['dark', 'light']) {
                await evalv(`document.documentElement.dataset.themeMode = '${mode}'; document.querySelector('${linkTools}').open = true`);
                assert.equal(await evalv(`document.querySelector('${linkTools} a').href`), 'https://network.example/layouts?surface=bot.controls');
                const bounds = await evalv(`[...document.querySelector('${linkTools}').querySelectorAll('summary,a,input,button')].map(el => { const r = el.getBoundingClientRect(); return [el.tagName, r.height, r.left, r.right, innerWidth]; })`);
                assert.ok(bounds.every(([,h,l,r,w]) => h >= 44 && l >= 0 && r <= w), width + '/' + mode + ': tappable, within viewport: ' + JSON.stringify(bounds));
            }
        }
        await evalv(`document.querySelector('${linkTools} input').value = 'https://network.example/layouts/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; document.querySelector('${linkTools} form').requestSubmit()`);
        assert.ok(await until(`document.querySelector('${linkTools} [role=status]').textContent.includes('Save to keep')`), 'preview was opened by the editor');
        assert.equal(await evalv(`window.ovArrange.layout().parts.find(p => p.id === 'battery').visible`), false);
        assert.equal(calls.save, null, 'opening a layout does not save it');
        await evalv(`document.querySelector('${linkTools} input').value = 'https://network.example/layouts/s/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; document.querySelector('${linkTools} form').requestSubmit()`);
        assert.ok(await until(`document.querySelector('${linkTools} [role=status]').textContent.includes('no longer available')`), 'missing link explained');
        assert.equal(await evalv(`window.ovArrange.layout().parts.find(p => p.id === 'battery').visible`), false, 'failed read leaves editor untouched');
        const openLink = (c) => evalv(`(() => { const t = document.querySelector('${linkTools}'); t.querySelector('[role=status]').textContent = ''; t.querySelector('input').value = 'https://network.example/layouts/s/${c.repeat(32)}'; t.querySelector('form').requestSubmit(); })()`);
        const linkStatus = `document.querySelector('${linkTools} [role=status]').textContent`;
        const partOf = (id) => evalv(`window.ovArrange.layout().parts.find(p => p.id === '${id}')`);
        // late-save-cannot-acknowledge-new-preview: Save of A is still pending when preview B opens; A's answer
        // must not mark B saved. B stays on the parts, Save stays on and the editor does not say Saved.
        const savedA = await partOf('battery');
        calls.save = null; calls.hold = [];
        await evalv(`document.querySelector('.ov-arrange-bar [data-save]').click()`);
        const held = async () => { const end = Date.now() + 8000; while (Date.now() < end) { if (calls.hold.length) return true; await wait(50); } return false; };
        assert.ok(await held(), 'Save of A is pending at Network');
        await openLink('b');
        assert.ok(await until(`${linkStatus}.includes('Waiting for Save') || ${linkStatus}.includes('Save to keep')`), 'B was read while A was saving');
        const release = calls.hold; calls.hold = null; release.forEach((end) => end());
        assert.ok(await until(`!document.querySelector('.ov-arrange-bar [data-share]').disabled && ${linkStatus}.includes('Save to keep')`), 'A finished and B is open');
        assert.deepEqual(calls.save.layout.parts.find(p => p.id === 'battery').place, savedA.place, 'A was saved as it was');
        assert.equal(calls.save.layout.parts.find(p => p.id === 'battery').visible, false);
        assert.equal((await partOf('battery')).place.y, 6, 'B is on the parts');
        assert.equal(await evalv(`document.querySelector('.ov-arrange-bar [data-save]').disabled`), false, 'B is still saveable');
        assert.doesNotMatch(await evalv(`document.querySelector('.ov-arrange-bar [data-status]').textContent`), /^Saved/, 'A\'s Saved is not shown for B');
        calls.save = null;
        // hidden-overlap: a hidden part sharing cells with a visible one is valid to the SDK, so the preview opens.
        const sdk = require('openvibe-sdk/ui-layout');
        assert.ok(sdk.validate(catalog, shared('h'.repeat(32))).ok, 'the SDK accepts a hidden part under a visible one');
        await openLink('h');
        assert.ok(await until(`${linkStatus}.length > 0 && !${linkStatus}.startsWith('Opening')`), 'the hidden-overlap read finished');
        assert.match(await evalv(linkStatus), /Save to keep/, 'the hidden-overlap preview opens');
        assert.deepEqual((await partOf('stop')).place, (await partOf('stick')).place);
        assert.equal((await partOf('stop')).visible, false);
        // A visible part over Stop is still refused by the same rules.
        assert.equal(sdk.validate(catalog, { ...shared('h'.repeat(32)), parts: shared('h'.repeat(32)).parts.map(p => p.id === 'stop' ? { ...p, visible: true } : p) }).ok, false);
        await openLink('a');
        assert.ok(await until(`${linkStatus}.includes('Save to keep')`), 'back to an ordinary preview');
        assert.equal(calls.save, null, 'opening layouts saves nothing');
        await evalv(`document.querySelector('${linkTools}').open = false`);
        await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
        // Stop is off by default; the Arrange palette adds it as one ordinary part.
        assert.ok(await evalv(`document.querySelector('[data-ov-part="stop"]').hidden`), 'Stop is hidden by default');
        assert.ok(await until(`!!document.querySelector('[data-add-stop]')`), 'the palette offers Stop');
        await evalv(`document.querySelector('[data-add-stop]').click()`);
        assert.ok(await until(`!document.querySelector('[data-ov-part="stop"]').hidden`), 'Add Stop shows it');
        const savedIt = async () => { const end = Date.now() + 8000; while (Date.now() < end) { if (calls.save && calls.save.layout) return true; await wait(50); } return false; };
        assert.ok(await savedIt(), 'adding it saves the layout');
        // The stick and Stop are in their own cells; the old pad wrapper flattens.
        assert.ok(await evalv(`getComputedStyle(document.querySelector('.widget-drive')).display === 'contents'`), 'the drive section flattens so its parts are grid cells');
        const before = await evalv(`window.ovArrange.layout().parts.find((p) => p.id === 'stick').place.y`);
        for (let i = 0; i < 2; i++) await evalv(`(() => { const el = document.querySelector('[data-ov-part="stick"]'); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); })()`);
        assert.equal(await evalv(`window.ovArrange.layout().parts.find((p) => p.id === 'stick').place.y`), before + 2, 'the stick moved two cells down');
        await evalv(`document.querySelector('[data-save]').click()`);
        assert.ok(calls.save && calls.save.layout, 'Save posted the layout to the panel route');
        // Ask OpenVibe: previewed, then kept.
        await evalv(`(() => { const f = document.querySelector('form[data-ask]'); f.querySelector('input').value = 'put Stop first'; f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); })()`);
        assert.ok(await until(`!!document.querySelector('.ov-arrange-preview')`), 'the suggestion is previewed');
        await evalv(`document.querySelector('.ov-arrange-preview [data-keep]').click()`);
        assert.equal(await evalv(`window.ovArrange.layout().parts.find((p) => p.id === 'stop').place.x`), 0, 'Keep applied the suggestion');
        assert.ok(calls.suggest && calls.suggest.words === 'put Stop first', 'the words reached the panel route');
        // The Controls v2 store becomes the person's first layout once, then is gone.
        const ctx2 = await browser.newContext();
        const p2 = await h.openPage(browser, ctx2, { width: 390, height: 800 });
        const p2until = async (expr) => { const end = Date.now() + 8000; while (Date.now() < end) { const v = await p2.evaluate(expr); if (v) return v; await wait(50); } return false; };
        await p2.goto(base + '/panel/r1', { quietMs: 150, maxMs: 8000 });
        await p2.evaluate(`localStorage.setItem('ov-bot-pad-prefs', JSON.stringify({ hand: 'left', size: 'l', readouts: 'off' }))`);
        await p2.goto(base + '/panel/r1', { quietMs: 150, maxMs: 8000 });
        assert.ok(await p2until(`localStorage.getItem('ov-bot-pad-prefs') === null`), 'the old store is retired after one migration');
        const migrated = JSON.parse(await p2.evaluate(`document.getElementById('ov-arrange-data').textContent`));
        assert.strictEqual(migrated.layout.parts.find((p) => p.id === 'stop').visible, false, 'Stop stays off in a migrated layout');
        assert.deepEqual(migrated.layout.parts.find((p) => p.id === 'stick').place, { x: 0, y: 0, w: 3, h: 3 }, 'the pad takes its larger size');
        assert.equal(migrated.layout.parts.find((p) => p.id === 'battery').visible, false, 'the readouts are folded');
        assert.ok(await p2until(`!!document.querySelector('.widgets[data-ov-arranged]')`), 'the migrated layout is drawn on the parts');
        assert.equal(JSON.parse(await p2.evaluate(`document.getElementById('ov-arrange-data').textContent`)).layoutSource, 'default', 'the page was drawn from the default before the migration');
        await p2.close();

        console.log('arrange-browser: Arrange on the panel, grid move, Save to the panel route, AI preview and Keep, and the pad store migrated once');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
