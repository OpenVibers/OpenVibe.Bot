'use strict';
// The owner's switches on a robot's page (12-07, the owner: "make it easier to toggle controls or stop them from
// openvibe.bot so that i dont have to keep asking you to turn driver motors or other shit off"). Show off keeps viewers'
// wheels locked (private); a show lets viewers watch (invite) or drive (their last way, crowd by default); Stop
// everything ends the show, locks the robot to its owner and sends it a halt. Only the owner sees or uses them.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const ownerSwitches = require('../server/owner-switches');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const get = (p, user) => fetch(t.base + p, { redirect: 'manual', headers: user ? cookie(user) : {} });
    const post = (p, user, body, headers = {}) => fetch(t.base + p, {
        method: 'POST', redirect: 'manual', body,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(user ? cookie(user) : {}), ...headers },
    });
    const { robot } = await t.robot(alex, { name: 'Show rover', profile_id: 'adeept.adr036', access_policy: 'private', limits: { max_command_ms: 400 } });
    const row = () => t.domain.robots.get(robot.id);
    const limitsOf = (r) => (typeof r.limits === 'string' ? JSON.parse(r.limits) : r.limits);

    await check('the owner sees their switches on the robot page; nobody else does', async () => {
        const mine = await (await get(`/r/${robot.id}`, alex)).text();
        assert.ok(mine.includes('Your switches') && mine.includes('Start a show') && mine.includes('Stop everything'));
        assert.ok(mine.includes('viewers&#39; controls are locked') || mine.includes("viewers' controls are locked"), 'no show: it says the wheels are locked');
        assert.ok(mine.includes(`action="/r/${robot.id}/stop-everything"`));
        await t.domain.robots.update(robot.id, { listed: true }).catch(() => null);
        const theirs = await get(`/r/${robot.id}`, bob);
        assert.ok(!(await theirs.text()).includes('Your switches'), 'another person never sees the owner\'s switches');
    });

    await check('Start a show, then let viewers drive: invite, then crowd; the robot\'s other settings stay', async () => {
        let r = await post(`/r/${robot.id}/switches`, alex, 'show=on');
        assert.strictEqual(r.status, 303);
        assert.match(r.headers.get('location'), new RegExp(`/r/${robot.id}\\?done=show#owner`));
        let rb = await row();
        assert.strictEqual(rb.access_policy, 'invite', 'a show on its own: viewers watch');
        assert.strictEqual(limitsOf(rb).show, true);
        assert.strictEqual(limitsOf(rb).max_command_ms, 400, 'the robot\'s own limits are kept');
        r = await post(`/r/${robot.id}/switches`, alex, 'viewers=drive');
        rb = await row();
        assert.strictEqual(rb.access_policy, 'crowd', 'viewers drive all at once by default');
        const page = await (await get(`/r/${robot.id}`, alex)).text();
        assert.ok(page.includes('Show on: viewers drive (all at once).') && page.includes('Viewers only watch') && page.includes('End the show'));
    });

    await check('a robot whose viewers took turns goes back to turns at the next show', async () => {
        await t.domain.robots.update(robot.id, { access_policy: 'queue' });
        await post(`/r/${robot.id}/switches`, alex, 'show=off');
        let rb = await row();
        assert.strictEqual(rb.access_policy, 'private');
        assert.strictEqual(limitsOf(rb).show_policy, 'queue');
        await post(`/r/${robot.id}/switches`, alex, 'show=on');
        await post(`/r/${robot.id}/switches`, alex, 'viewers=drive');
        rb = await row();
        assert.strictEqual(rb.access_policy, 'queue');
    });

    await check('Stop everything: show off, private, a halt sent; the page says so', async () => {
        const sent = [];
        const real = t.hub.operatorCommand;
        t.hub.operatorCommand = async (id, principal, subject, msg) => { sent.push({ id, kind: msg.kind, subject }); return { id: msg.id, result: 'done' }; };
        try {
            const r = await post(`/r/${robot.id}/stop-everything`, alex, '');
            assert.strictEqual(r.status, 303);
            assert.match(r.headers.get('location'), /done=stopped#owner/);
        } finally { t.hub.operatorCommand = real; }
        const rb = await row();
        assert.strictEqual(rb.access_policy, 'private');
        assert.strictEqual(limitsOf(rb).show, false);
        assert.deepStrictEqual(sent.map((s) => s.kind), ['halt'], 'one halt went to the robot');
        const page = await (await get(`/r/${robot.id}?done=stopped`, alex)).text();
        assert.ok(page.includes('Stopped: the show is off'));
    });

    await check('only the owner may flip them, and only from this site', async () => {
        assert.strictEqual((await post(`/r/${robot.id}/switches`, bob, 'show=on')).status, 404);
        assert.strictEqual((await post(`/r/${robot.id}/stop-everything`, bob, '')).status, 404);
        const signedOut = await post(`/r/${robot.id}/switches`, null, 'show=on');
        assert.ok([302, 303, 401].includes(signedOut.status), 'signed out: sign in first');
        assert.strictEqual((await post(`/r/${robot.id}/switches`, alex, 'show=on', { Origin: 'https://evil.example' })).status, 403);
        assert.strictEqual((await row()).access_policy, 'private', 'none of those changed anything');
    });

    await check('the switches read a robot as it is', async () => {
        assert.deepStrictEqual(ownerSwitches.switchesOf({ access_policy: 'crowd', limits: {} }), { show: true, viewers_drive: true, viewer_style: 'crowd', access_policy: 'crowd' });
        assert.deepStrictEqual(ownerSwitches.switchesOf({ access_policy: 'private', limits: { show_policy: 'queue' } }), { show: false, viewers_drive: false, viewer_style: 'queue', access_policy: 'private' });
        assert.strictEqual(ownerSwitches.policyFor(true, false, 'queue'), 'invite');
    });

    await done(t);
})();
