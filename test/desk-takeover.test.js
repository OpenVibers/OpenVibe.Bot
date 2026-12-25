'use strict';
// Take over / Give back a desk from its live screen (plan item 22, OpenVibe Link #293): a desk link's page has the
// button, and it and the owner's API send screen_stream take or give for the desk on show; the machine's own answer
// sets the button. Never on the owner's own screen, a watch-only link, another person or a desk a Run session holds;
// one press at a time per desk; an answer that does not say who holds the desk is no hold; a new screen ends it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/app');

/** public/screen-share.js on a desk link's page, with just enough DOM, and a fetch the test answers by hand. */
function sharePage() {
    const el = (attrs = {}) => {
        const listeners = {};
        return { dataset: { ...attrs }, hidden: false, disabled: false, textContent: '', title: '', attrs: {}, classList: { toggle() {} },
            setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
            addEventListener(type, fn) { listeners[type] = fn; }, fire(type) { return listeners[type] && listeners[type]({}); },
            querySelector() { return null; }, focus() {} };
    };
    const hold = el(); hold.textContent = 'Take over'; hold.setAttribute('aria-pressed', 'false');
    const note = el(); const fig = el();
    const parts = { '[data-share-hold]': hold, '[data-share-note]': note, '[data-screen-state]': fig };
    const main = el({ share: '/screen/tok', control: '1' });
    main.querySelector = (sel) => parts[sel] || null;
    const calls = [];
    const fetch = (url, opts = {}) => new Promise((resolve) => calls.push({ url, method: opts.method || 'GET', answer: (body, status = 200) => resolve({ ok: status < 400, status, json: async () => body }) }));
    const sandbox = { document: { querySelector: (sel) => (sel === 'main[data-share]' ? main : null) }, location: { search: '' }, URLSearchParams, fetch, setInterval() {}, setTimeout, clearTimeout, JSON };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'screen-share.js'), 'utf8'), sandbox);
    return { hold, note, calls, tick: () => new Promise((r) => setImmediate(r)) };
}

(async () => {
    await check('the button: Take over, then Give back from the machine\'s answer; an older look does not undo it', async () => {
        const p = sharePage();
        const look = p.calls.shift();   // the first look at the state, still on its way
        assert.strictEqual(look.url, '/screen/tok/state.json');
        const press = p.hold.fire('click');
        assert.deepStrictEqual([p.calls[0].url, p.calls[0].method, p.hold.disabled], ['/screen/tok/take', 'POST', true]);
        p.hold.fire('click');
        assert.strictEqual(p.calls.length, 1, 'a second press while the first waits sends nothing');
        p.calls.shift().answer({ held: true, desk: 'desk-a' });
        await press;
        assert.deepStrictEqual([p.hold.textContent, p.hold.getAttribute('aria-pressed'), p.hold.disabled], ['Give back', 'true', false]);
        look.answer({ live: true, online: true, held: false });
        await p.tick(); await p.tick();
        assert.strictEqual(p.hold.textContent, 'Give back', 'the look from before the press is older than its answer');
        const give = p.hold.fire('click');
        assert.strictEqual(p.calls[0].url, '/screen/tok/give');
        p.calls.shift().answer({ code: 'bot.device_timeout', detail: 'the computer did not answer: press again to check' }, 504);
        await give;
        assert.deepStrictEqual([p.hold.textContent, p.note.textContent], ['Give back', 'the computer did not answer: press again to check'], 'no answer changes nothing');
    });

    // Bot's own 1 s heartbeat, not the helpers' 200 ms: a busy box must not drop the machine mid-test.
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_WHIP_BASE: 'https://ingest.openre.test/whip/', BOT_HEARTBEAT_MS: '1000' } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const COMPUTER = { screen: { level: 'trusted', tool: 'grim', stream: true }, input: { level: 'trusted' },
        desk: { level: 'trusted', window_manager: 'openbox', input: true, screen: true, named: true, max_desks: 4 } };
    // A fake Link that answers take and give as #293 does: only for the desk its live screen shows now.
    const link = { shown: null, held: new Set(), delay: 0, noHeld: false };
    const seen = [];
    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'agent-box' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
    const config = await c.waitFor((m) => m.type === 'config');
    c.send(frame('status', { capabilities: { computer: COMPUTER }, drivers: [], faults: [] }));
    const telemetry = (live) => c.send(frame('telemetry', { sensors: { computer_level: 'trusted', computer_screen_stream: live ? 'live' : 'off' } }));
    telemetry(false);
    c.ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.type !== 'command') return;
        seen.push(m);
        const v = m.value || {};
        if (m.kind !== 'screen_stream') return c.send(frame('ack', { id: m.id, data: {} }));
        if (v.action === 'start') { link.shown = v.desk || 'main'; link.held.clear(); return c.send(frame('ack', { id: m.id, data: { streaming: true, until_ms: Date.now() + v.seconds * 1000 } })); }
        if (v.action === 'stop') { link.shown = null; link.held.clear(); return c.send(frame('ack', { id: m.id, data: { stopped: true } })); }
        setTimeout(() => {
            if (link.noHeld) return c.send(frame('ack', { id: m.id, data: {} }));
            if (v.action === 'give') { const was = link.held.delete(v.desk); return c.send(frame('ack', { id: m.id, data: { held: false, desk: v.desk, given: was } })); }
            if (link.shown !== v.desk) return c.send(frame('nack', { id: m.id, fault_code: 'not_ready', message: 'show this desk\'s live screen first: a desk is taken over from its live screen' }));
            link.held.add(v.desk);
            c.send(frame('ack', { id: m.id, data: { held: true, desk: v.desk } }));
        }, link.delay);
    });
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
    c.ws.on('close', () => clearInterval(beat));
    await poll(() => t.hub.computerOf(deviceId) !== null);

    const post = async (p) => { const r = await fetch(t.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return { status: r.status, json: await r.json().catch(() => null) }; };
    const stateOf = async (tok) => (await (await fetch(`${t.base}/screen/${tok}/state.json`)).json());
    const takes = () => seen.filter((m) => m.kind === 'screen_stream' && ['take', 'give'].includes(m.value.action)).map((m) => [m.value.action, m.value.desk]);
    const makeLink = async (body) => (await t.call('POST', `/api/v1/machines/${deviceId}/watch-links`, { user: alex, body: { minutes: 60, ...body } })).json.url.split('/screen/')[1];
    const deskUse = await makeLink({ control: true, desk: 'desk-a' });
    const deskWatch = await makeLink({ desk: 'desk-a' });
    const mainUse = await makeLink({ control: true });

    await check('a desk link to use it has Take over; a watch link and the owner\'s own screen do not', async () => {
        assert.match(await (await fetch(`${t.base}/screen/${deskUse}`)).text(), /<button type="button" class="button" data-share-hold aria-pressed="false"[^>]*>Take over<\/button>/);
        assert.doesNotMatch(await (await fetch(`${t.base}/screen/${deskWatch}`)).text(), /data-share-hold/);
        assert.doesNotMatch(await (await fetch(`${t.base}/screen/${mainUse}`)).text(), /data-share-hold/);
    });

    await check('before the desk is on show the machine says no in its own words, and nobody holds it', async () => {
        const r = await post(`/screen/${deskUse}/take`);
        assert.strictEqual(r.status, 409, JSON.stringify(r.json));
        assert.strictEqual(r.json.code, 'bot.device_refused');
        assert.match(r.json.detail, /live screen first/);
        assert.deepStrictEqual(takes(), [['take', 'desk-a']]);
        assert.strictEqual((await stateOf(deskUse)).held, false);
    });

    await check('Take over sends take for the desk on show; the state says held; Give back sends give', async () => {
        assert.strictEqual((await post(`/screen/${deskUse}/start`)).status, 200);
        // The machine says its screen is live (Bot keeps at most a few samples a second, so it says it until it is kept).
        assert.ok(await poll(async () => { telemetry(true); await t.wait(300); return (await stateOf(deskUse)).state === 'live'; }), 'the screen is live');
        let r = await post(`/screen/${deskUse}/take`);
        assert.deepStrictEqual([r.status, r.json], [200, { held: true, desk: 'desk-a' }]);
        assert.deepStrictEqual(seen.at(-1).value, { action: 'take', desk: 'desk-a' }, 'only the action and the desk go');
        assert.strictEqual((await stateOf(deskUse)).held, true);
        const audit = await t.db.many("SELECT value, result FROM command_audit WHERE robot_id = $1 AND kind = 'screen_stream' ORDER BY id", [deviceId]);
        assert.deepStrictEqual(audit.at(-1), { value: { action: 'take', desk: 'desk-a' }, result: 'ack' });
        r = await post(`/screen/${deskUse}/give`);
        assert.deepStrictEqual([r.status, r.json], [200, { held: false, desk: 'desk-a' }]);
        assert.strictEqual((await stateOf(deskUse)).held, false);
    });

    await check('two presses at once: one reaches the machine, the other waits its turn', async () => {
        link.delay = 300;
        const before = takes().length;
        const [a, b] = await Promise.all([post(`/screen/${deskUse}/take`), post(`/screen/${deskUse}/take`)]);
        link.delay = 0;
        assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
        assert.strictEqual([a, b].find((x) => x.status === 409).json.code, 'bot.command_pending');
        assert.strictEqual(takes().length, before + 1, 'one take went');
        assert.strictEqual((await stateOf(deskUse)).held, true);
    });

    await check('a restarted Bot still says the person holds the desk, while the machine keeps it', async () => {
        // A deploy restarts Bot, not the machine: its live screen and the hold go on, so the page must not offer
        // Take over (the agent "has" it) while the agent's steps there still wait. A fresh copy of the module is
        // what the next process loads.
        const file = require.resolve('../server/machine-screen');
        const loaded = require.cache[file];
        delete require.cache[file];
        try {
            const { createMachineScreen } = require(file);
            const device = await t.domain.devices.get(deviceId);
            const restarted = createMachineScreen({ domain: t.domain, hub: t.hub });
            assert.strictEqual((await restarted.state(device, alex.subject, { desk: 'desk-a' })).held, true, 'held after a restart');
            // No live screen runs past 30 minutes, and the machine gives the desk back with it: no hold outlives that.
            const later = createMachineScreen({ domain: t.domain, hub: t.hub, now: () => Date.now() + 31 * 60000 });
            assert.strictEqual((await later.state(device, alex.subject, { desk: 'desk-a' })).held, false, 'past the longest screen');
        } finally { require.cache[file] = loaded; }
        assert.strictEqual((await stateOf(deskUse)).held, true);
    });

    await check('the owner\'s API holds and gives the same desk; nobody else may', async () => {
        const hold = (user, body) => t.call('POST', `/api/v1/machines/${deviceId}/screen/hold`, { user, body });
        let r = await hold(alex, { take: false, desk: 'desk-a' });
        assert.deepStrictEqual([r.status, r.json.held, r.json.desk], [200, false, 'desk-a'], r.text);
        assert.strictEqual((await stateOf(deskUse)).held, false, 'the share page sees the owner\'s give');
        const before = takes().length;
        assert.strictEqual((await hold(bob, { take: true, desk: 'desk-a' })).status, 404, 'another person');
        assert.strictEqual((await hold(alex, { take: 'yes', desk: 'desk-a' })).status, 422);
        r = await hold(alex, { take: true, desk: 'main' });
        assert.deepStrictEqual([r.status, r.json.code], [422, 'bot.desk_only'], 'never the owner\'s own screen');
        assert.strictEqual((await hold(alex, { take: true, desk: '../x' })).status, 422);
        assert.strictEqual(takes().length, before, 'none of those reached the machine');
    });

    await check('a watch link, a link to the owner\'s screen and a desk a Run session holds never send it', async () => {
        const before = takes().length;
        let r = await post(`/screen/${deskWatch}/take`);
        assert.deepStrictEqual([r.status, r.json.code], [403, 'bot.share_watch_only']);
        r = await post(`/screen/${mainUse}/take`);
        assert.deepStrictEqual([r.status, r.json.code], [422, 'bot.desk_only']);
        await t.domain.deskLeases.create({ deviceId, desk: 'desk-a', session: 'ses_1', owner: alex.subject, width: 1280, height: 800, shared: false });
        r = await post(`/screen/${deskUse}/take`);
        assert.deepStrictEqual([r.status, r.json.code], [409, 'bot.desk_leased']);
        await t.domain.deskLeases.remove(deviceId, 'desk-a');
        assert.strictEqual(takes().length, before);
    });

    await check('an answer that does not say who holds the desk is no hold', async () => {
        link.noHeld = true;
        const r = await post(`/screen/${deskUse}/take`);
        link.noHeld = false;
        assert.strictEqual(r.status, 502);
        assert.strictEqual((await stateOf(deskUse)).held, false);
    });

    await check('a new live screen or a stopped one ends the hold, as the machine does', async () => {
        assert.strictEqual((await post(`/screen/${deskUse}/take`)).json.held, true);
        // Its time is up: the machine ends the screen (and gives the desk back), so the page never says it is held.
        assert.ok(await poll(async () => { telemetry(false); await t.wait(300); return (await stateOf(deskUse)).state === 'off'; }));
        assert.strictEqual((await stateOf(deskUse)).held, false, 'a screen that ended');
        assert.ok(await poll(async () => { telemetry(true); await t.wait(300); return (await stateOf(deskUse)).state === 'live'; }));
        assert.strictEqual((await post(`/screen/${deskUse}/start`)).status, 200);
        assert.strictEqual((await stateOf(deskUse)).held, false, 'a new screen');
        assert.strictEqual((await post(`/screen/${deskUse}/take`)).json.held, true);
        assert.strictEqual((await post(`/screen/${deskUse}/stop`)).status, 200);
        assert.strictEqual((await stateOf(deskUse)).held, false, 'a stopped screen');
    });

    c.close();
    await done(t);
})().catch((err) => { console.error(err); process.exit(1); });
