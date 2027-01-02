'use strict';
// The embeddable panel (plan T15 step R9, s2): GET /panel/:id/embed framed only by BOT_EMBED_ORIGINS, and the
// anonymous read-only /watch socket that carries an embed_public robot's public state and nothing else.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { loadConfig } = require('../server/config');
const { renderPanel } = require('../server/web/render');

(async () => {
    const SIM = { id: 'sim.rover', name: 'Simulated rover', commands: { drive: { axes: { throttle: [-1, 1], steer: [-1, 1] } } }, widgets: [{ type: 'drive', label: 'Drive', command: { kind: 'drive' } }, { type: 'latency', label: 'Latency' }] };
    const robotRow = { id: 'rob_e1', name: 'Rover', profile_id: 'sim.rover' };

    await check('BOT_WATCH_MAX_PER_IP and BOT_WATCH_MAX_PER_ROBOT default to 20 and 500; a guest\'s place waits 30 s for a reload', () => {
        assert.deepStrictEqual(loadConfig({}).watch, { guestGraceMs: 30000, maxPerIp: 20, maxPerRobot: 500 });
        assert.deepStrictEqual(loadConfig({ BOT_WATCH_MAX_PER_IP: '3', BOT_WATCH_MAX_PER_ROBOT: '0', BOT_GUEST_GRACE_MS: '1000' }).watch, { guestGraceMs: 1000, maxPerIp: 3, maxPerRobot: 1 });
    });

    await check('embed mode: no topbar, controls only for the role, links open a new tab', () => {
        const watcher = renderPanel({ robot: robotRow, profile: SIM, role: 'watcher', allowed_commands: [], mode: 'embed', signedIn: false });
        assert.ok(watcher.includes('class="embed-page"') && !watcher.includes('class="topbar"'));
        assert.ok(!watcher.includes('data-estop') && !watcher.includes('data-embed-form'));
        assert.ok(watcher.includes('data-role="watcher"') && watcher.includes('data-allowed="[]"'));
        assert.ok(!/<button(?![^>]*disabled)[^>]*data-(hold|stop)/.test(watcher), 'a control is enabled for a watcher');
        // Ask 353 (2026-11-11): in the head's row, as an icon with its words for screen readers.
        assert.match(watcher, /<a class="button embed-open" href="\/panel\/rob_e1" target="_blank" rel="noopener" title="Open on openvibe.bot"><svg[^>]*>.*?<\/svg><span>Open on openvibe.bot<\/span><\/a>/);
        for (const a of watcher.match(/<a [^>]*>/g)) assert.ok(a.includes('target="_blank"') && a.includes('rel="noopener"'), a);
        const signedIn = renderPanel({ robot: robotRow, profile: SIM, role: 'watcher', allowed_commands: [], mode: 'embed', signedIn: true });
        assert.ok(!signedIn.includes('Open on openvibe.bot'));
        const owner = renderPanel({ robot: { ...robotRow, embed_public: true }, profile: SIM, role: 'owner', allowed_commands: ['drive', 'halt'], mode: 'embed' });
        // The one link: the offline note's "Your robots", to a new tab (12-02).
        assert.ok(!owner.includes('data-estop') && !owner.includes('data-embed-form') && !owner.replace(/<p class="notice owner-offline"[\s\S]*?<\/p>/, '').includes('<a '));
        const page = renderPanel({ robot: robotRow, profile: SIM, role: 'owner', allowed_commands: ['drive'] });
        assert.ok(page.includes('class="panel-page"') && page.includes('class="topbar"') && page.includes('data-embed-form'));
    });

    await check('one surface (12-01): no second video in a frame, slide buttons on the video, a quiet ask for the person\'s role', () => {
        const { loadProfiles } = require('../server/profiles');
        const mecanum = [...loadProfiles().values()].find((x) => x.id === 'adeept.adr036.mecanum');
        const embedded = renderPanel({ robot: robotRow, profile: mecanum, role: 'owner', allowed_commands: ['drive', 'actuator', 'halt'], mode: 'embed', noVideo: true });
        assert.ok(!embedded.includes('data-camera-screen'), 'the stream\'s player is above it (?video=0): no camera tile in the frame');
        assert.ok(renderPanel({ robot: robotRow, profile: mecanum, role: 'owner', allowed_commands: ['drive'], mode: 'embed' }).includes('data-camera-screen'), 'another page\'s frame keeps it');
        const page = renderPanel({ robot: robotRow, profile: mecanum, role: 'owner', allowed_commands: ['drive', 'actuator', 'halt'] });
        assert.ok(page.includes('data-camera-screen'), 'openvibe.bot\'s own page keeps its camera');
        const overlay = renderPanel({ robot: robotRow, profile: mecanum, role: 'owner', allowed_commands: ['drive', 'actuator', 'halt'], mode: 'embed', view: 'overlay' });
        assert.ok(overlay.includes('data-axis="y"'), 'the two slide buttons over the video');
        // 12-02: Maticus's channel still showed his old, offline robot; its owner is told which one, and how to switch.
        assert.match(embedded, /data-owner-offline role="status" hidden>[^<]*is offline\. To show another of your robots here[\s\S]*Put the buttons under my OpenVibe\.Live stream[\s\S]*href="\/robots" target="_blank"/);
        assert.ok(!page.includes('data-owner-offline'), 'only in a frame on someone\'s stream');
        // 12-02, the owner: the ••• "should be like an arrow … and should have a tooltip", the lights "dont really match",
        // "improve the gui layout of both panel and on stream modes".
        assert.match(overlay, /<div class="bot-actions">[\s\S]*data-rgb-flip="lights"[\s\S]*<button type="button" class="bot-more bot-control"[^>]*title="Open the full panel under the video"><svg[^>]*>[\s\S]*?<\/svg><span class="bot-more-label">Panel<\/span><\/button><\/div>/, 'one row at the top right: the lights, then Panel with its mark, word and tooltip');
        assert.ok(!overlay.includes('•••'), 'no ••• any more');
        assert.ok(!embedded.includes('type="color"') && /data-rgb-set="lights" data-color="#ffffff"/.test(embedded) && embedded.includes('data-rgb-off="lights"'), 'the lights are swatches and Off, never the browser\'s colour box');
        assert.match(embedded, /<div class="status-row" data-status-row>(?:[\s\S](?!data-widget="drive"))*data-widget="telemetry"[\s\S]*data-widget="battery"/, 'the readings share one row');
        assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8'), /\[data-owner-offline\]'\)\) el\.hidden = !\(now === 'offline' && myRole === 'owner'\)/);
        assert.ok(overlay.includes('<div class="pad pad--slide" data-bot-hit>'), 'a hit area of their own: Live clips its frame to those (12-02)');
        assert.ok(!overlay.includes('data-stick-mode') && !embedded.includes('data-stick-mode'), 'no Turn/Slide toggle anywhere');
        const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8');
        assert.match(client, /m\.role === 'watcher' && !silentAsked && !ticket\)[\s\S]{0,300}ov-bot-ticket-request', robot_id: ROBOT_ID, silent: true/);
    });

    await check('the panel client: a watcher joins on /watch and never sends anything but join; a camera tile plays only its URL', () => {
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8');
        assert.match(js, /let watcher = main\.dataset\.role === 'watcher';/);
        assert.match(js, /const path = watcher \? '\/watch' : '\/control';/);
        // A watcher sends join only; the one exception is a guest's drive on a crowd robot whose owner let guests steer,
        // and only once its joined frame allowed drive (server/realtime.js crowdGuests).
        // A watcher sends join, and (11-23) take_turn / leave_turn where guests may take turns, and (12-03) its moves in the
        // stage's game (Bot decides whether guests may play); a command only as a guest
        // holding a place (the queue's kinds) or as a crowd's guest steering (drive).
        assert.match(js, /if \(watcher && frame\.type !== 'join' && frame\.type !== 'take_turn' && frame\.type !== 'leave_turn' && frame\.type !== 'stage_input'\s*&& !\(frame\.type === 'command' && \(guestTurn \? allowed\.includes\(frame\.kind\) : \(frame\.kind === 'drive' \|\| frame\.kind === 'actuator'\) && allowed\.includes\(frame\.kind\)\)\)\) return false;/);
        // The live camera reads the server's attribute, the pinned mediasoup-client build Live loads, and
        // the sfu-viewer-* flow; a page with no tile carrying it never imports anything.
        assert.match(js, /for \(const tile of \$\$\('\[data-signaling-url\]'\)\) liveCamera\(tile\);/);
        assert.match(js, /import\(MEDIASOUP_URL\)/);
        assert.match(js, /const MEDIASOUP_URL = 'https:\/\/esm\.sh\/mediasoup-client@3\.18\.7';/);
        assert.match(js, /type: 'sfu-viewer-consume'/);
    });

    const t = await boot({ env: { BOT_WATCH_MAX_PER_IP: '2', BOT_WATCH_MAX_PER_ROBOT: '3' } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const get = (p, user) => fetch(t.base + p, { redirect: 'manual', headers: user ? cookie(user) : {} });
    let ipN = 0;
    // Each watcher from its own address unless one is named (the test server trusts one proxy hop, as production).
    const watch = (ip = `10.0.0.${++ipN}`) => t.ws('/watch', { headers: { 'X-Forwarded-For': ip } });
    const EMBED_CSP = "default-src 'self'; script-src 'self' https://esm.sh https://static.cloudflareinsights.com; connect-src 'self' wss://ingest.openre.stream https://cloudflareinsights.com; frame-ancestors 'self' https://openvibe.live https://www.openvibe.live; object-src 'none'; base-uri 'self'";
    const auditCount = async (id) => (await t.domain.audit.list(id, { limit: 100 })).length;

    const { robot: open } = await t.robot(alex, { name: 'Public rover' });
    await t.domain.robots.setEmbedPublic(open.id, true);
    const { robot: closed } = await t.robot(alex, { name: 'Private rover' });

    await check('GET /panel/:id/embed: a public robot to anyone, with the embed CSP, no cookie and never a redirect', async () => {
        const r = await get(`/panel/${open.id}/embed`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-security-policy'), EMBED_CSP);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.strictEqual(r.headers.get('set-cookie'), null);
        const html = await r.text();
        assert.ok(html.includes('data-role="watcher"') && html.includes('data-allowed="[]"') && html.includes('class="embed-page"'));
        assert.ok(html.includes('Open on openvibe.bot'));
        assert.ok(t.hub.isOnline(`dev_sim_${open.id}`), 'the embed starts the simulator as the panel does');
        // The rest of the site still refuses every frame.
        assert.match((await get(`/panel/${open.id}`, alex)).headers.get('content-security-policy'), /frame-ancestors 'self';/);
        assert.match((await get('/robots', alex)).headers.get('content-security-policy'), /frame-ancestors 'none';/, 'the directory (a Frame page) refuses every frame');
    });

    await check('framed by this site\'s own page (/r/:id), the embed asks the edge for no second Cloudflare beacon', async () => {
        const framed = (site) => fetch(`${t.base}/panel/${open.id}/embed`, { redirect: 'manual', headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': site } });
        const own = await framed('same-origin');
        assert.strictEqual(own.status, 200);
        assert.strictEqual(own.headers.get('cache-control'), 'no-store, no-transform', 'the page around it already carries the beacon');
        assert.strictEqual((await framed('cross-site')).headers.get('cache-control'), 'no-store', 'a Live channel\'s frame keeps its own');
        const opened = await fetch(`${t.base}/panel/${open.id}/embed`, { headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' } });
        assert.strictEqual(opened.headers.get('cache-control'), 'no-store', 'opened on its own, it keeps its own');
        const refused = await fetch(`${t.base}/panel/${closed.id}/embed`, { headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' } });
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.headers.get('cache-control'), 'no-store, no-transform');
    });

    await check('a robot that is not public: 403 with a link out and no robot data; unknown: 404; members keep their role', async () => {
        const r = await get(`/panel/${closed.id}/embed`);
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.headers.get('content-security-policy'), EMBED_CSP);
        assert.strictEqual(r.headers.get('set-cookie'), null);
        const html = await r.text();
        assert.ok(!html.includes('Private rover') && !html.includes('data-robot-id'));
        assert.match(html, /href="\/panel\/rob_[0-9A-Za-z]+#on-stream" target="_blank" rel="noopener">Open on openvibe\.bot</, 'to the owner\'s "On your stream" card');
        assert.strictEqual((await get(`/panel/${closed.id}/embed`, bob)).status, 403);
        assert.strictEqual((await get('/panel/rob_nothing/embed')).status, 404);
        const owner = await get(`/panel/${closed.id}/embed`, alex);
        assert.strictEqual(owner.status, 200);
        const oh = await owner.text();
        assert.ok(oh.includes('data-role="owner"') && !oh.includes('data-estop') && !oh.includes('data-embed-form') && !oh.includes('Open on openvibe.bot'));
        const stranger = await (await get(`/panel/${open.id}/embed`, bob)).text();
        assert.ok(stranger.includes('data-role="watcher"') && !stranger.includes('Open on openvibe.bot'));
    });

    await check('a live session\'s signaling URL reaches the anonymous public embed; a private robot is refused before it', async () => {
        // A camera that streams (a simulated rover's camera is drawn in the page, never played).
        const { robot: open } = await t.robot(alex, { name: 'Public car', profile_id: 'adeept.adr036' });
        await t.domain.robots.setEmbedPublic(open.id, true);
        const code = (await t.call('POST', `/api/v1/robots/${open.id}/pairing-code`, { user: alex })).json;
        const paired = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: open.id, code: code.code } });
        assert.strictEqual(paired.status, 201, paired.text);
        const streamId = (await t.db.maybe('SELECT openre_stream_id FROM robots WHERE id = $1', [open.id])).openre_stream_id;
        const session = t.openre.goLive(streamId);
        const html = await (await get(`/panel/${open.id}/embed`)).text();
        assert.ok(html.includes(`data-signaling-url="ws://127.0.0.1:9936/w/${session.id}"`), 'the public embed plays the robot\'s live session');
        assert.ok(!html.includes(paired.json.publish_key) && !html.includes('ork_'), 'the ingest key is never on the page');
        t.openre.endLive(session.id);
        assert.ok(!(await (await get(`/panel/${open.id}/embed`)).text()).includes('data-signaling-url'), 'no session: the placeholder');
        // The private robot's anonymous embed is refused outright, so its video can reach no one.
        const refused = await get(`/panel/${closed.id}/embed`);
        assert.strictEqual(refused.status, 403);
        assert.ok(!(await refused.text()).includes('data-signaling-url'));
    });

    await check('/watch: join answers the public state only, and a robot that is not public (or unknown) is refused', async () => {
        const w = await watch();
        w.send({ type: 'join', robot_id: closed.id });
        assert.strictEqual((await w.waitFor((m) => m.type === 'error')).code, 'bot.not_an_operator');
        w.send({ type: 'join', robot_id: 'rob_nothing' });
        await w.waitFor((m) => m.type === 'error' && w.messages.filter((x) => x.type === 'error').length === 2);
        assert.strictEqual(w.messages[1].code, 'bot.not_an_operator');
        w.send({ type: 'join', robot_id: open.id });
        const j = await w.waitFor((m) => m.type === 'joined');
        assert.strictEqual(j.role, 'watcher');
        assert.deepStrictEqual(j.allowed_commands, []);
        assert.strictEqual(j.profile.id, 'sim.rover');
        assert.strictEqual(j.robot, undefined);
        assert.deepStrictEqual(Object.keys(j.state).sort(), ['battery', 'battery_percent', 'drive', 'head', 'latency_ms', 'online', 'ready', 'robot_id', 'telemetry']);
        const s = await w.waitFor((m) => m.type === 'robot_state' && m.state.telemetry);
        // The profile's readouts by the driver's keys, and a simulated rover's camera view; never the raw drive or pose.
        assert.deepStrictEqual(Object.keys(s.state.telemetry).sort(), ['sensors', 'sim'], 'the drive and pose telemetry reached a watcher');
        assert.deepStrictEqual(Object.keys(s.state.telemetry.sensors).sort(), ['distance_cm', 'line']);
        assert.ok(s.state.online && s.state.battery > 0);
        w.close();
    });

    await check('every frame but join/leave answers bot.read_only and reaches neither the device nor the audit', async () => {
        const w = await watch();
        w.send({ type: 'join', robot_id: open.id });
        await w.waitFor((m) => m.type === 'joined');
        const before = await auditCount(open.id);
        for (const f of [{ type: 'command', id: 'x1', kind: 'drive', value: { throttle: 1 } }, { type: 'command', kind: 'halt' }, { type: 'command', id: 'x2', kind: 'halt' }, { type: 'estop' }, { type: 'pair' }]) w.send(f);
        await w.waitFor(() => w.messages.filter((m) => m.type === 'error').length >= 5);
        assert.deepStrictEqual(w.messages.filter((m) => m.type === 'error').map((m) => m.code), Array(5).fill('bot.read_only'));
        assert.ok(!w.messages.some((m) => m.type === 'command_result'));
        await t.wait(100);
        assert.strictEqual(await auditCount(open.id), before);
                const tele = (m) => m.type === 'robot_state' && m.state.telemetry;
        assert.ok(await w.waitFor(tele));
        assert.strictEqual(t.hub.deviceState(`dev_sim_${open.id}`).telemetry.drive.throttle || 0, 0, 'the robot moved');
        w.close();
    });

    await check('readouts carry only the profile\'s sensor keys', async () => {
        const { robot: arm } = await t.robot(alex, { name: 'Arm', profile_id: 'adeept.adr036' });
        await t.domain.robots.setEmbedPublic(arm.id, true);
        const dev = t.hub.attachSim({ id: 'dev_fake_arm', robot_ids: JSON.stringify([arm.id]), kind: 'onboard' }, { onFrame() {} });
        await dev.ready;
        const a = await watch();
        a.send({ type: 'join', robot_id: arm.id });
        await a.waitFor((m) => m.type === 'joined');
        dev.deliver({ type: 'telemetry', events: ['bump'], battery: 0.5, sensors: { ultrasonic: 42, secret: 7 }, pose: { x: 1 } });
        const s = await a.waitFor((m) => m.type === 'robot_state' && m.state.telemetry);
        assert.deepStrictEqual(s.state.telemetry, { sensors: { ultrasonic: 42 } });
        assert.strictEqual(s.state.battery, 0.5);
        a.close();
        t.hub.detachSim('dev_fake_arm');
    });

    await check('turning embedding off closes every watcher of the robot with 4003', async () => {
        const { robot } = await t.robot(alex, { name: 'Briefly public' });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        const w = await watch();
        w.send({ type: 'join', robot_id: robot.id });
        await w.waitFor((m) => m.type === 'joined');
        const r = await fetch(`${t.base}/robots/${robot.id}/embed`, { method: 'POST', redirect: 'manual', body: 'embed_public=off', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...cookie(alex) } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(await w.waitForClose(), 4003);
    });

    await check('caps: sockets per address and watchers per robot close 4003; an oversized frame closes the socket', async () => {
        const one = await watch('10.9.9.9');
        const two = await watch('10.9.9.9');
        const three = await watch('10.9.9.9');
        assert.strictEqual(await three.waitForClose(), 4003);
        one.close(); two.close();
        await one.waitForClose(); await two.waitForClose();
        const again = await watch('10.9.9.9');
        again.send({ type: 'join', robot_id: open.id });
        assert.ok(await again.waitFor((m) => m.type === 'joined'), 'the address was not released');

        const { robot } = await t.robot(alex, { name: 'Crowded' });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        const crowd = [];
        for (let i = 0; i < 3; i++) {
            const w = await watch();
            w.send({ type: 'join', robot_id: robot.id });
            await w.waitFor((m) => m.type === 'joined');
            crowd.push(w);
        }
        const late = await watch();
        late.send({ type: 'join', robot_id: robot.id });
        assert.strictEqual(await late.waitForClose(), 4003);
        crowd.forEach((w) => w.close());

        again.ws.send('x'.repeat(5000));
        assert.strictEqual(await again.waitForClose(), 1009);
    });

    t.app.locals.sim.stopAll();
    await t.close();
    done();
})();
