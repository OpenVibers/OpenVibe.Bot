'use strict';
// Plan card 15 AW-03: openvibe.link/machines shows a machine's own model use, sharing and the desktop as three
// separate rows (OpenVibe Link's ai plugin `ai.uses`), each with the Link's own sentence, never one "AI on" switch. A
// state comes only from a current reading; nothing says where prompts go before a privacy review confirmed it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { aiUses, AI_USES_FRESH_MS, NOT_CONFIRMED } = require('../server/machine-ai-uses');

// What the Link's ai plugin describes (Link PR #289's ai.uses, PR #297's ai.local), sharing off.
const OWN_SAYS = 'Your own requests use the models on this machine.';
const uses = ({ sharing = false, where = 'this machine', ownSays = OWN_SAYS } = {}) => ({
    own: { on: true, where, models: ['llama3.1:8b', 'qwen2.5:7b'], says: ownSays,
        states: { ready: 'A model answers your requests here.', busy: 'A model here is answering now. A new request is refused until it is done, not sent elsewhere.', offline: 'No model answers now. Your requests are refused until one does; they are sent nowhere else.' } },
    sharing: { on: sharing, models: sharing ? ['llama3.1:8b'] : [],
        says: sharing ? 'On. Opted-in requests from other people may use the offered models. This machine sees those prompts.' : 'Off. Other people\'s requests never come here.',
        states: { off: 'Off. Other people\'s requests never come here.', offline: 'On, but no offered model answers here now.', closed: 'On, but outside its hours now.', paused: 'On, but paused while this machine is in use.', ready: 'On. Opted-in requests from other people may use the offered models. This machine sees those prompts.', waiting: 'On, but waiting for this machine\'s pool.' } },
    desktop: { on: false, state: 'separate', says: 'Using or sharing these models gives no one the screen, keyboard, files or browser. That is the computer plugin\'s own permission.' },
});
const LOCAL_NOT = { confirmed: false, models: [], not_confirmed: { 'llama3.1:8b': 'own_server' }, review: 'none', says: 'It is not confirmed where a prompt for your models is answered or that it stays on this machine, so OpenVibe does not say it does.' };
const offer = (enabled) => ({ enabled, models: enabled ? ['llama3.1:8b'] : [], hours: { start: 0, end: 24 }, concurrency: 1, price: { in_per_million: 0, out_per_million: 0 }, audience: 'everyone' });
const ai = ({ sharing = false, local = LOCAL_NOT, ...rest } = {}) => ({ models: ['llama3.1:8b', 'qwen2.5:7b'], ready: true, max_tokens: 4096, offer: offer(sharing), uses: uses({ sharing, ...rest }), ...(local ? { local } : {}) });
const NOW = 1_800_000_000_000;
const live = { online: true, at: NOW - 1000 };
const byKey = (rows) => Object.fromEntries(rows.map((r) => [r.key, r]));

(async () => {
    await check('three rows, each its own switch and sentence; sharing never turns on with own use, and the desktop never with either', async () => {
        const rows = aiUses(ai(), { ai_own: 'ready', ai_sharing: 'off' }, live, NOW);
        assert.deepStrictEqual(rows.map((r) => r.key), ['own', 'sharing', 'desktop']);
        const r = byKey(rows);
        assert.deepStrictEqual([r.own.on, r.sharing.on, r.desktop.on], [true, false, false]);
        assert.strictEqual(r.sharing.says, 'Off. Other people\'s requests never come here.');
        assert.deepStrictEqual([r.sharing.state, r.sharing.models], ['off', []]);
        assert.match(r.desktop.says, /gives no one the screen/);
        const shared = byKey(aiUses(ai({ sharing: true }), { ai_own: 'busy', ai_sharing: 'paused' }, live, NOW));
        assert.deepStrictEqual([shared.own.on, shared.sharing.on, shared.desktop.on], [true, true, false]);
        assert.deepStrictEqual([shared.sharing.state, shared.sharing.now_says, shared.sharing.models], ['paused', 'On, but paused while this machine is in use.', ['llama3.1:8b']]);
        assert.deepStrictEqual([shared.own.state, shared.own.now_says], ['busy', 'A model here is answering now. A new request is refused until it is done, not sent elsewhere.']);
        // A Link that says its desktop is on is not believed: this plugin never gives the screen or the browser.
        const claim = ai(); claim.uses.desktop = { on: true, state: 'granted', says: 'x' };
        assert.deepStrictEqual([byKey(aiUses(claim, {}, live, NOW)).desktop.on, byKey(aiUses(claim, {}, live, NOW)).desktop.state], [false, 'separate']);
    });

    await check('a missing, late or offline reading is no state at all, never the last one shown as now', async () => {
        const s = { ai_own: 'ready', ai_sharing: 'ready' };
        const stale = byKey(aiUses(ai({ sharing: true }), s, { online: true, at: NOW - AI_USES_FRESH_MS - 1 }, NOW));
        assert.deepStrictEqual([stale.own.state, stale.own.now_says, stale.sharing.state, stale.sharing.now_says], [null, null, null, null]);
        const away = byKey(aiUses(ai({ sharing: true }), s, { online: false, at: NOW - 10 }, NOW));
        assert.deepStrictEqual([away.own.state, away.sharing.state], [null, null]);
        // Ahead of the clock, never stored, or not in the frame: no state.
        for (const [reading, sensors] of [[{ online: true, at: NOW + 5000 }, s], [{ online: true, at: null }, s], [live, {}], [live, { ai_own: 'great', ai_sharing: 'yes' }]]) {
            const r = byKey(aiUses(ai({ sharing: true }), sensors, reading, NOW));
            assert.deepStrictEqual([r.own.state, r.sharing.state], [null, null], JSON.stringify(reading));
        }
        // What the configuration fixes stays: the rows and their sentences, the switches as they are.
        assert.deepStrictEqual([stale.own.on, stale.sharing.on], [true, true]);
        // A Link from before ai.uses: no rows, not three invented ones.
        assert.strictEqual(aiUses({ models: ['m'], ready: true, offer: offer(false) }, s, live, NOW), null);
        assert.strictEqual(aiUses(null, s, live, NOW), null);
    });

    await check('sharing follows Bot\'s own gate, and its state agrees with it', async () => {
        // The Link says sharing is on, but its offer names no model: the gate lets no other person in, so the row is off.
        const half = ai(); half.uses = uses({ sharing: true }); half.offer = { ...offer(true), models: [] };
        const r = byKey(aiUses(half, { ai_sharing: 'ready' }, live, NOW));
        assert.deepStrictEqual([r.sharing.on, r.sharing.state, r.sharing.models], [false, null, []]);
        assert.strictEqual(r.sharing.says, 'Off. Other people\'s requests never come here.');
        // Sharing revoked while the reading still says ready: off, never "ready".
        const revoked = byKey(aiUses(ai({ sharing: false }), { ai_sharing: 'ready' }, live, NOW));
        assert.deepStrictEqual([revoked.sharing.on, revoked.sharing.state, revoked.sharing.now_says], [false, null, null]);
        // The other way: the offer is on but the Link's words say off: no sentence rather than a wrong one.
        const words = ai({ sharing: true }); words.uses.sharing = uses({ sharing: false }).sharing;
        const w = byKey(aiUses(words, { ai_sharing: 'off' }, live, NOW));
        assert.deepStrictEqual([w.sharing.on, w.sharing.says, w.sharing.state], [true, null, null]);
    });

    await check('nothing says where prompts go until a privacy review confirmed it', async () => {
        for (const local of [LOCAL_NOT, null]) {
            const r = byKey(aiUses(ai({ local }), { ai_own: 'ready' }, live, NOW));
            assert.strictEqual(r.own.says, local ? LOCAL_NOT.says : NOT_CONFIRMED);
            assert.doesNotMatch(r.own.says, /use the models on this machine/);
            assert.deepStrictEqual([r.own.where, r.own.state, r.own.now_says], [null, 'ready', null], 'no "answers here" before a review');
            const off = byKey(aiUses(ai({ local }), { ai_own: 'offline' }, live, NOW));
            assert.match(off.own.now_says, /sent nowhere else/);
        }
        const confirmed = byKey(aiUses(ai({ local: { ...LOCAL_NOT, confirmed: true, review: 'current', says: 'A privacy review confirmed it.' } }), { ai_own: 'ready' }, live, NOW));
        assert.deepStrictEqual([confirmed.own.says, confirmed.own.where, confirmed.own.now_says], [OWN_SAYS, 'this machine', 'A model answers your requests here.']);
        // A server off this machine and its network is a warning, shown as the Link says it.
        const far = 'Your own requests go to a model server that is not on this machine or your network.';
        const elsewhere = byKey(aiUses(ai({ where: 'elsewhere', ownSays: far }), {}, live, NOW));
        assert.deepStrictEqual([elsewhere.own.says, elsewhere.own.where], [far, 'elsewhere']);
        // The Link's words are bounded: no control characters, no novel.
        const long = byKey(aiUses(ai({ where: 'elsewhere', ownSays: `a\u0007b${'x'.repeat(1000)}` }), {}, live, NOW));
        assert.ok(long.own.says.startsWith('a b') && long.own.says.length === 300);
    });

    // End to end: a Link's status and telemetry over /device, read by the network's hub as the person.
    // The grace outlasts the clock jump below ("grown old while the machine kept beating"): with none, the heartbeat
    // sweep could land inside the jump, before the next beat, and mark the still-connected machine offline for good.
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: String(4 * AI_USES_FRESH_MS) } });
    const alex = t.network.newUser('alex');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const hub = (path) => t.call('GET', path, { sub: 'svc:network', cap: ['bot.machine.manage'], headers: { 'X-OV-Subject': alex.subject } });
    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'model-pc' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
    const config = await c.waitFor((m) => m.type === 'config');
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
    c.ws.on('close', () => clearInterval(beat));
    /** Sends the telemetry until the hub's row shows `want` (a sample inside the telemetry window is dropped). */
    async function until(sensors, want, ms = 8000) {
        const end = Date.now() + ms;
        let last = null;
        while (Date.now() < end) {
            if (sensors) c.send(frame('telemetry', { sensors }));
            const got = await hub(`/api/v1/machines/${deviceId}`);
            last = got.json;
            const m = got.json && (got.json.machine || got.json);
            if (m && m.computer && want(m.computer)) return m.computer;
            await t.wait(120);
        }
        throw new Error(`never: ${JSON.stringify(last)}`);
    }

    await check('the hub reads three separate rows from the Link, and live states only while they are current', async () => {
        c.send(frame('status', { capabilities: { ai: { ai: ai() } }, drivers: [], faults: [] }));
        const comp = await until({ ai_busy: 0, ai_own: 'ready', ai_sharing: 'off' }, (x) => Array.isArray(x.ai_uses) && x.ai_uses[0].state === 'ready');
        const r = byKey(comp.ai_uses);
        assert.deepStrictEqual(comp.ai_uses.map((x) => [x.key, x.on]), [['own', true], ['sharing', false], ['desktop', false]]);
        assert.deepStrictEqual([r.sharing.state, r.desktop.state, r.own.says], ['off', 'separate', LOCAL_NOT.says]);
        // The Link's raw ai.uses is not passed on beside them: its unchecked sentence says "on this machine".
        assert.ok(comp.ai && !('uses' in comp.ai), JSON.stringify(comp.ai));
        assert.deepStrictEqual(comp.ai.models, ['llama3.1:8b', 'qwen2.5:7b']);
        // The owner offers the models: sharing turns on alone; own use and the desktop are as they were.
        c.send(frame('status', { capabilities: { ai: { ai: ai({ sharing: true }) } }, drivers: [], faults: [] }));
        const shared = await until({ ai_busy: 1, ai_own: 'busy', ai_sharing: 'paused' }, (x) => x.ai_uses && x.ai_uses[1].on && x.ai_uses[1].state === 'paused');
        assert.deepStrictEqual(shared.ai_uses.map((x) => [x.key, x.on, x.state]), [['own', true, 'busy'], ['sharing', true, 'paused'], ['desktop', false, 'separate']]);
        // A frame without the ai plugin's sensors (the plugin stopped): no state, not the last one.
        const gone = await until({ computer_level: 'ask' }, (x) => x.ai_uses && x.ai_uses[0].state === null);
        assert.deepStrictEqual(gone.ai_uses.map((x) => x.state), [null, null, 'separate']);
        // A reading that has grown old while the machine kept beating: no state.
        await until({ ai_own: 'ready', ai_sharing: 'ready' }, (x) => x.ai_uses[0].state === 'ready');
        t.clock.offset += AI_USES_FRESH_MS + 1000;
        const late = await until(null, (x) => x.ai_uses[0].state === null);
        assert.deepStrictEqual(late.ai_uses.map((x) => x.state), [null, null, 'separate']);
        t.clock.offset = 0;
        // Offline: the rows stay from what it last declared, with no state.
        await until({ ai_own: 'ready', ai_sharing: 'ready' }, (x) => x.ai_uses[0].state === 'ready');
        c.ws.close();
        const away = await until(null, (x) => x.ai_uses && x.ai_uses[0].state === null && x.ai_uses[1].state === null);
        assert.deepStrictEqual(away.ai_uses.map((x) => [x.key, x.on]), [['own', true], ['sharing', true], ['desktop', false]]);
    });

    /** A second fake Link with the ai plugin, sharing off, that answers every ai command; resolves once Bot stored it. */
    async function link(node) {
        const p = t.network.addNode(node);
        const s = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(p)}` } });
        const id = (await s.waitFor((m) => m.type === 'hello')).device_id;
        await s.waitFor((m) => m.type === 'config');
        s.ws.on('message', (raw) => {
            let m; try { m = JSON.parse(raw.toString()); } catch { return; }
            if (m.type === 'command' && m.kind === 'ai') s.send(frame('ack', { id: m.id, data: { model: m.value.model, message: { role: 'assistant', content: 'ok' } } }));
        });
        s.send(frame('status', { capabilities: { ai: { ai: ai() } }, drivers: [], faults: [] }));
        const end = Date.now() + 8000;
        while (Date.now() < end) {
            const d = await t.db.maybe('SELECT capabilities FROM devices WHERE id = $1', [id]);
            if (d && d.capabilities && d.capabilities.ai) return { s, id };
            await t.wait(30);
        }
        throw new Error('the status was never stored');
    }

    await check('sharing Off is true: the own-use switch never lets a community request in', async () => {
        const { s, id } = await link({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'own-only' });
        // The owner lets their own AI use the models, and shares nothing.
        const on = await t.call('POST', `/api/v1/machines/${id}/ai-models`, { sub: 'svc:network', cap: ['bot.machine.manage'], headers: { 'X-OV-Subject': alex.subject }, body: { on: true } });
        assert.strictEqual(on.status, 200, on.text);
        const row = byKey(on.json.machine.computer.ai_uses);
        assert.deepStrictEqual([row.own.on, row.sharing.on, row.sharing.says], [true, false, 'Off. Other people\'s requests never come here.']);
        const ask = (model) => t.call('POST', `/api/v1/machines/${id}/commands`, { sub: 'svc:ai', cap: ['bot.machine.ai'], headers: { 'X-OV-Subject': alex.subject },
            body: { kind: 'ai', value: { model, messages: [{ role: 'user', content: 'x' }] } } });
        const community = await ask('community/llama3.1:8b');
        assert.deepStrictEqual([community.status, community.json && community.json.code], [403, 'bot.agent_not_allowed'], community.text);
        assert.match(community.json.detail || '', /not offered/);
        // The owner's own request still runs there.
        const own = await ask('llama3.1:8b');
        assert.deepStrictEqual([own.status, own.json && own.json.result], [200, 'ack'], own.text);
        s.ws.close();
    });

    await check('the Link\'s raw ai.uses reaches no other route: a robot\'s devices list leaves it out too', async () => {
        const { robot } = await t.robot(alex);
        const { s, id } = await link({ owner: alex.subject, ref: robot.id, name: 'robot-pc' });
        const list = await t.call('GET', `/api/v1/robots/${robot.id}/devices`, { user: alex });
        assert.strictEqual(list.status, 200, list.text);
        const dev = list.json.devices.find((d) => d.id === id);
        assert.ok(dev, list.text);
        assert.doesNotMatch(JSON.stringify(dev), /use the models on this machine/);
        assert.ok(!('uses' in dev.capabilities.ai.ai), JSON.stringify(dev.capabilities));
        // The rest of what the Link declared stays as it was.
        assert.deepStrictEqual([dev.capabilities.ai.ai.models, dev.capabilities.ai.ai.offer.enabled, dev.capabilities.ai.ai.local.confirmed], [['llama3.1:8b', 'qwen2.5:7b'], false, false]);
        s.ws.close();
    });

    await done();
})();
