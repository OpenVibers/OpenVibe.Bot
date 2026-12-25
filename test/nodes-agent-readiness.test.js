'use strict';
// Each coding agent's Ready or why not on OpenVibe's official machines (plan 49): GET /api/v1/nodes carries, for an
// official machine only, what its Link last reported per agent (installed, signed in, limit windows), when it was
// checked, and Ready or the reason it is not. Installed is not signed in; a machine that is offline, or whose reading
// stopped, is never Ready; no reading at all is "Not checked yet", never an empty list; a community machine says nothing
// about its owner's agents.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    // An hour's grace and an hour to reauth: the clock moves on by minutes here and the machine must stay online through
    // it (it goes offline when its socket closes). A real Link sends `reauth` with a fresh token before the 330 s
    // deadline; this one does not, so without the hour Bot closes it (4002) as soon as the clock passes that deadline.
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '3600000', BOT_NODE_REAUTH_MS: '3600000' } });
    const owner = t.network.newUser('alex');
    const lender = t.network.newUser('lena');
    const ownerToken = t.network.signUser(owner, { role: 'admin', is_owner: true });
    let seq = 0;
    const appNow = () => Date.now() + t.clock.offset;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: appNow(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const nodes = async () => { const r = await t.call('GET', '/api/v1/nodes', { token: null }); assert.strictEqual(r.status, 200, r.text); return r; };
    const nodeOf = async (id) => (await nodes()).json.nodes.find((n) => n.id === id);
    const byAgent = (n) => Object.fromEntries(n.agent_readiness.agents.map((a) => [a.agent, a]));

    /** A Network-paired machine of `who` that lends jobs, beating like a real Link until closed. */
    async function machine(who) {
        const principal = t.network.addNode({ owner: who.subject, ref: `worker:${who.subject}`, name: 'ov-node' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        await c.waitFor((m) => m.type === 'config');
        await t.db.query('UPDATE devices SET shared_jobs = true WHERE id = $1', [deviceId]);
        const beat = (fields = {}) => c.send(frame('heartbeat', { t: appNow(), ...fields }));
        const keep = setInterval(() => { try { beat(); } catch { /* closed */ } }, 80);
        c.onClose = () => clearInterval(keep);
        return { c, deviceId, beat };
    }
    const stored = (id, pred) => poll(async () => { const r = await t.db.maybe('SELECT fleet, fleet_at FROM devices WHERE id = $1', [id]); return r && r.fleet && pred(r) ? r : null; });

    const inAnHour = () => new Date(appNow() + 3600_000).toISOString();
    const fleet = () => [
        { agent: 'claude', installed: true, signed_in: true, windows: [{ name: '5 hours', used: 40, limit: 100, resets_at: inAnHour() }] },
        { agent: 'codex', installed: true, signed_in: true, windows: [{ name: 'week', used: 97, limit: 100, resets_at: inAnHour() }] },
        { agent: 'gemini', installed: true, signed_in: false },
        { agent: 'opencode', installed: false, signed_in: false },
    ];

    let ours;
    let theirs;
    try {
        ours = await machine(owner);
        theirs = await machine(lender);
        const marked = await t.call('PUT', `/api/v1/machines/${ours.deviceId}/official`, { token: ownerToken, body: { official: true } });
        assert.strictEqual(marked.status, 200, marked.text);
        // Born before: an official machine that has never sent a reading (a row from the release before Codes C9c).
        const silent = ids.newId('device');
        await t.db.query(`INSERT INTO devices (id, name, kind, credential_hash, owner_subject, created_at, updated_at, shared_jobs, official, official_at)
            VALUES ($1, 'ov-node-02', 'server', 'hash-silent', $2, $3, $3, true, true, $3)`, [silent, owner.subject, new Date(appNow()).toISOString()]);

        await check('no reading yet: not checked, never an empty list', async () => {
            const n = await nodeOf(silent);
            assert.deepStrictEqual(n.agent_readiness, { checked_at: null, why: 'Not checked yet', agents: null });
        });

        await check('per agent: installed, signed in, limits, check time, and Ready or why not', async () => {
            const sent = fleet();
            ours.beat({ fleet: sent });
            theirs.beat({ fleet: sent });
            const row = await stored(ours.deviceId, () => true);
            await stored(theirs.deviceId, () => true);
            const n = await nodeOf(ours.deviceId);
            assert.strictEqual(n.online, true);
            assert.strictEqual(n.agent_readiness.checked_at, new Date(row.fleet_at).toISOString());
            assert.strictEqual(n.agent_readiness.why, null);
            const a = byAgent(n);
            assert.deepStrictEqual(a.claude, { agent: 'claude', installed: true, signed_in: true, limits: sent[0].windows, ready: true, why: null });
            assert.deepStrictEqual([a.codex.ready, a.codex.why], [false, `week limit full until ${sent[1].windows[0].resets_at}`]);
            assert.deepStrictEqual([a.gemini.installed, a.gemini.ready, a.gemini.why], [true, false, 'Not signed in'], 'installed is not signed in');
            assert.deepStrictEqual([a.opencode.ready, a.opencode.why], [false, 'Not installed']);
        });

        await check('a community machine says nothing about its owner\'s agents', async () => {
            const r = await nodes();
            const community = r.json.nodes.find((x) => !x.official);
            assert.strictEqual(community.agent_readiness, null);
            assert.strictEqual(r.json.nodes.filter((x) => !x.official).length, 1);
            assert.ok(!r.text.includes(theirs.deviceId) && !r.text.includes(lender.subject));
        });

        await check('a reading that stopped is not Ready', async () => {
            t.clock.offset += 6 * 60_000;
            const n = await nodeOf(ours.deviceId);
            assert.strictEqual(n.online, true, 'the machine still beats; only its reading is old');
            assert.strictEqual(n.agent_readiness.why, 'Not checked in the last 5 minutes');
            assert.ok(n.agent_readiness.agents.every((a) => !a.ready), 'no agent is Ready on an old reading');
            assert.strictEqual(byAgent(n).gemini.why, 'Not signed in', 'the agent\'s own reason comes first');
        });

        await check('a fresh reading after the window freed: Ready again', async () => {
            const before = (await t.db.maybe('SELECT fleet_at FROM devices WHERE id = $1', [ours.deviceId])).fleet_at;
            const sent = fleet().map((a) => (a.agent === 'codex' ? { ...a, windows: [{ name: 'week', used: 97, limit: 100, resets_at: new Date(appNow() + 60_000).toISOString() }] } : a));
            ours.beat({ fleet: sent });
            await stored(ours.deviceId, (r) => new Date(r.fleet_at).getTime() > new Date(before).getTime());
            assert.strictEqual(byAgent(await nodeOf(ours.deviceId)).codex.ready, false, 'still full until it resets');
            t.clock.offset += 2 * 60_000;
            const a = byAgent(await nodeOf(ours.deviceId));
            assert.deepStrictEqual([a.codex.ready, a.codex.why, a.claude.ready], [true, null, true], 'a reset that has passed frees the window');
        });

        await check('an offline machine is not Ready, and keeps its last reading', async () => {
            ours.c.close();
            const n = await poll(async () => { const x = await nodeOf(ours.deviceId); return x.online ? null : x; });
            assert.ok(n, 'went offline');
            assert.strictEqual(n.agent_readiness.why, 'Machine offline');
            assert.ok(n.agent_readiness.agents.every((a) => !a.ready));
            assert.strictEqual(byAgent(n).claude.signed_in, true, 'the last reading stands');
        });

        await check('a stored row is bounded again before it is shown', async () => {
            await t.db.query('UPDATE devices SET fleet = $2::jsonb, fleet_at = $3 WHERE id = $1', [silent,
                JSON.stringify([{ agent: 'claude', installed: true, signed_in: true, account: 'ada@example.com', api_key: 'sk-secret',
                    credit_expiry: [{ name: 'Promo credit 7731', balance: 4321.5, currency: 'USD', expires_at: inAnHour() }] }, { agent: 'Bad ID!' }]),
                new Date(appNow()).toISOString()]);
            const r = await nodes();
            const n = r.json.nodes.find((x) => x.id === silent);
            assert.deepStrictEqual(n.agent_readiness.agents.map((a) => a.agent), ['claude']);
            assert.strictEqual(n.agent_readiness.why, 'Machine offline');
            assert.ok(!r.text.includes('sk-secret') && !r.text.includes('ada@example.com'));
            // The owner's machine list carries an agent's promotional credit (#817); the public list never does.
            assert.ok(!r.text.includes('credit_expiry') && !r.text.includes('Promo credit 7731') && !r.text.includes('4321.5'));
        });
    } finally {
        for (const m of [ours, theirs]) if (m) try { m.c.close(); } catch { /* closed */ }
    }
    await done(t);
})();
