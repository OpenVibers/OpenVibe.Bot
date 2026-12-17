'use strict';
/**
 * The Stage editor's Robot data picker (Task R, 12-16): creators pick a robot path instead of typing {robot.…}.
 *   - the catalog lists the core robot paths, and robotPaths() adds only the bound robot profile's declared
 *     readout keys (readoutKeys/SENSOR_KEYS);
 *   - the Stage API serves the picker the same list and the same public state a stage view gets, live;
 *   - the editor loads the shared OpenVibePicker and builds its rows from that list, inserting at the caret;
 *   - the game-code help lists the same paths as ctx.robot.* with a copy button.
 *   node test/stage-robot-picker.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { ROBOT_PATHS, robotPaths, BINDING, cleanElement } = require('../server/stage/catalog');
const { readoutKeys } = require('../server/realtime');
const { loadProfiles } = require('../server/profiles');
const { boot, check, done } = require('./helpers/app');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

(async () => {
    await check('the catalog lists every core robot path, and robotPaths adds the declared sensor keys once', async () => {
        const core = ROBOT_PATHS.map((p) => p.path);
        assert.strictEqual(new Set(core).size, core.length, 'no duplicate core paths');
        for (const required of ['robot.online', 'robot.latency_ms', 'robot.battery', 'robot.battery_percent', 'robot.ready.why',
            'robot.drive.x', 'robot.drive.y', 'robot.drive.left', 'robot.drive.right', 'robot.drive.at', 'robot.head.value', 'robot.head.at']) {
            assert.ok(core.includes(required), `the picker lists ${required}`);
        }
        for (const p of ROBOT_PATHS) {
            assert.ok(BINDING.test(p.path), `${p.path} is a valid binding`);
            assert.deepStrictEqual(cleanElement({ kind: 'mod', props: { title: 'check', values: [p.path], presses: [] } }).props.values, [p.path], `Bot accepts ${p.path}`);
            assert.ok(p.group && p.label && p.words, `${p.path} says what it is`);
        }
        assert.deepStrictEqual(robotPaths([]), ROBOT_PATHS, 'no sensors: the catalog paths alone');
        const withSensors = robotPaths(['compass', 'signal', 'compass', 'bad-key', 'rssi']);
        assert.deepStrictEqual(withSensors.map((p) => p.path), [...core, 'robot.sensors.compass', 'robot.sensors.signal', 'robot.sensors.rssi'], 'declared sensors once each, unsafe keys ignored');
        assert.deepStrictEqual(withSensors.slice(core.length).map((p) => p.group), ['Sensors', 'Sensors', 'Sensors']);
        for (const p of withSensors.slice(core.length)) assert.ok(BINDING.test(p.path), `${p.path} is a valid binding`);

        const looi = loadProfiles().get('looi');
        assert.deepStrictEqual(readoutKeys(looi), ['compass', 'gyro', 'tilt', 'signal', 'rssi'], 'LOOI declares compass, gyro, tilt and signal (reported as rssi)');
        assert.deepStrictEqual(readoutKeys(loadProfiles().get('stream.stage')), [], 'a stream stage declares no sensors');
    });

    await check('the editor has a sheet-on-phone / popover-on-desktop picker built from the catalog paths, inserts at the caret, and helps game code', async () => {
        const editor = read('public/stage-editor.js');
        const css = read('public/panel.css');
        const page = read('server/stage/page.js');
        assert.ok(!page.includes('ov-picker'), 'no shared script that injects a style block (the page CSP forbids it)');
        assert.ok(!editor.includes('OpenVibePicker') && !/<select|el\('select'|\bselect\b\s*[}),]/.test(editor.slice(editor.indexOf('function robotPicker('), editor.indexOf('function robotPickerButton('))), 'no native select: the editor uses its own sheet/popover pattern');
        assert.match(editor, /const picker = el\('div', 'se-robot-picker', \{ role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Robot data'/);
        assert.match(editor, /head\.append\(el\('h2', '', \{ text: 'Robot data' \}\), x\)/);
        assert.match(editor, /const robotPathList = \(\) => \(state && state\.robot && Array\.isArray\(state\.robot\.paths\)/);
        assert.match(editor, /const value = robotValueText\(data\.state, p\.path\);/);
        assert.match(editor, /row\.append\(words, el\('span', 'se-robot-picker-value', \{ text: value \}\)\)/);
        assert.match(editor, /const ROBOT_DASH = '—'/, 'empty readings show an em dash');
        assert.match(editor, /text: 'Robot data', 'aria-haspopup': 'listbox'/, 'the trigger is named Robot data');
        assert.match(editor, /let insert = mode === 'list' \? path : `\{\$\{path\}\}`;/, 'text picks insert {robot.path} at the caret');
        assert.match(editor, /target\.value = before \+ insert \+ after;/, 'the insertion is at the saved caret');
        assert.match(editor, /target\.value = path;\n\s+try \{ target\.focus\(\); target\.setSelectionRange\(path\.length, path\.length\)/, 'a binding field gets one robot.path');
        assert.match(editor, /const words = field\('Words'.*\n\s+words\.append\(robotPickerButton\(t, 'braces'\)\);/, 'a text element has the picker');
        assert.match(editor, /const words = field\('Words'.*ticker|\n\s+words\.append\(robotPickerButton\(t, 'braces'\)\);\n\s+bodyBox\.append\(words\);\n\s+bodyBox\.append\(field\('Speed'/, 'the ticker has the picker');
        assert.match(editor, /row\.append\(robotPickerButton\(i, 'binding'\)\);/, 'every binding field has the picker');
        assert.match(editor, /const robotCodePaths = \(\) => robotPathList\(\)\.map\(\(p\) => p\.path\.replace\(\/\^robot\\\.\/, 'ctx\.robot\.'\)\)/);
        assert.match(editor, /robotCodeHelp\(\), el\('p', 'se-sub'/, 'the game Code tab has the ctx.robot help');
        assert.match(editor, /copyButton\(\(\) => robotCodePaths\(\)\.join\('\\n'\), 'Copy'\)/, 'the help has a copy button');
        assert.match(editor, /p\.path\.replace\(\/\^robot\\\.\/, 'ctx\.robot\.'\)/, 'the list is ctx.robot.*');
        assert.match(css, /\.se-robot-picker-row \{[^}]*min-height: 44px;/, 'rows are at least 44 px');
        assert.match(css, /@media \(max-width: 640px\), \(pointer: coarse\) and \(max-width: 900px\) \{\n\s+\.se-robot-veil \{[^}]*\}\n\s+\.se-robot-picker \{ left: 0; right: 0; bottom: 0; top: auto;/, 'phone: a sheet from the bottom');
        assert.match(css, /\.se-robot-picker \{[^}]*width: min\(380px, calc\(100vw - 24px\)\)/, 'desktop: a popover');
        assert.match(editor, /picker\.style\.left = `\$\{Math\.round\(left\)\}px`;\n\s+picker\.style\.top = `\$\{Math\.round\(top\)\}px`;/, 'desktop popover anchors to its button');
        assert.match(css, /\.se-robot-help \{/, 'the help is styled');
    });

    const t = await boot({ env: { BOT_HEARTBEAT_MS: '60000', BOT_OFFLINE_MISSES: '100' } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    const cookieFor = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const open = async (p, headers = {}) => { const s = await t.ws(p, { headers }); socks.push(s); return s; };
    let pickerPaths = null;
    try {
        const { robot, pairing } = await t.robot(alex, { name: 'MechaLOOI', profile_id: 'looi' });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        const deviceCall = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await open('/device', { Authorization: `Bearer ${deviceCall.json.credential}` });
        await dev.waitFor((m) => m.type === 'hello');
        await dev.waitFor((m) => m.type === 'config');

        await check('the page is the owner\'s and loads the editor without inline scripts', async () => {
            const res = await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookieFor(alex) });
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            assert.ok(html.includes('/panel/stage-editor.js'));
            const csp = res.headers.get('content-security-policy');
            assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
            assert.strictEqual((await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookieFor(bob) })).status, 403);
        });

        dev.send({ type: 'heartbeat', t: 1, rtt_ms: 12 });
        dev.send({ type: 'status', firmware: 'looi-test', estop_latched: false, capabilities: { drive: { type: 'differential', axes: ['throttle', 'steer'] }, looi_bridge: { operators_allowed: true, mode: 'DRIVE_AND_HEAD', speed_stage: '24', armed: true, link: 'up', yaw_limit: 90, yaw_from_center: -12.34, yaw_center_set: true } } });
        dev.send({ type: 'telemetry', battery: 72, events: [{ kind: 'probe' }], sensors: {
            compass: { heading: 212 }, gyro: { x: 1, y: 2, z: 3 }, tilt: { pitch: 4, roll: 5 }, rssi: -54,
            p7_battery: { pct: 72, at: '2026-12-16T00:00:00.000Z', unverified: false }, secret: 7,
        } });

        const robotDoc = async () => {
            const end = Date.now() + 8000;
            let last = null;
            while (Date.now() < end) {
                const res = await fetch(`${t.base}/panel/${robot.id}/stage/api/robot`, { headers: cookieFor(alex) });
                if (res.status === 200) {
                    last = await res.json();
                    if (last.state && last.state.online && last.state.telemetry && last.state.telemetry.sensors && last.state.telemetry.sensors.compass) return last;
                }
                await t.wait(40);
            }
            throw new Error(`robot data did not arrive: ${JSON.stringify(last)}`);
        };

        await check('the live robot data is the picker list (catalog paths + the profile sensors) and the same public state a stage view gets', async () => {
            const data = await robotDoc();
            pickerPaths = data.paths.map((p) => p.path);
            const looi = loadProfiles().get('looi');
            const sensors = readoutKeys(looi);
            assert.deepStrictEqual(data.sensors, sensors, 'the bound LOOI profile\'s declared readout keys');
            assert.deepStrictEqual(data.paths, JSON.parse(JSON.stringify(robotPaths(sensors))), 'picker paths = catalog robot paths + profile sensors');
            assert.deepStrictEqual(Object.fromEntries(data.paths.map((p) => [p.path, p.group])), Object.fromEntries([
                ...ROBOT_PATHS.map((p) => [p.path, p.group]),
                ...sensors.map((k) => [`robot.sensors.${k}`, 'Sensors']),
            ]), 'every catalog path is there, then each sensor');
            const st = data.state;
            assert.strictEqual(st.online, true);
            assert.deepStrictEqual([st.latency_ms, st.battery, st.battery_percent], [12, 0.72, 72]);
            assert.strictEqual(st.ready.why, null, 'ready.why is null when the robot can move');
            assert.match(JSON.stringify(st.ready), /"armed":true/);
            assert.deepStrictEqual(Object.keys(st.drive).sort(), ['at', 'left', 'right', 'x', 'y']);
            assert.deepStrictEqual(Object.keys(st.head).sort(), ['at', 'value']);
            assert.deepStrictEqual(Object.keys(st.telemetry.sensors).sort(), ['compass', 'gyro', 'p7_battery', 'rssi', 'tilt'], 'only declared readouts + p7_battery, never secret');
            assert.strictEqual(st.telemetry.sensors.secret, undefined);
            assert.deepStrictEqual(st.telemetry.sensors.compass, { heading: 212 });

            const v1 = await t.call('GET', `/api/v1/robots/${robot.id}/stage/robot`, { user: alex });
            assert.strictEqual(v1.status, 200);
            assert.deepStrictEqual(v1.json.paths, data.paths);
            assert.deepStrictEqual(v1.json.sensors, sensors);
            const listed = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex });
            assert.strictEqual(listed.status, 200);
            assert.deepStrictEqual(listed.json.robot.paths, data.paths, 'the stage GET carries the picker list too');
            assert.deepStrictEqual(listed.json.robot.sensors, sensors);
            const panel = await fetch(`${t.base}/panel/${robot.id}/stage/api`, { headers: cookieFor(alex) });
            assert.strictEqual(panel.status, 200);
            assert.deepStrictEqual((await panel.json()).robot.paths, data.paths);
            assert.strictEqual((await fetch(`${t.base}/panel/${robot.id}/stage/api/robot`, { headers: cookieFor(bob) })).status, 403, 'only the owner reads the picker state');
            assert.notStrictEqual((await t.call('GET', `/api/v1/robots/${robot.id}/stage/robot`, { user: bob })).status, 200);
        });

        if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
            console.log('stage-robot-picker: browser part skipped (no Chrome; set CHROME_BIN)');
        } else {
            await check('in Chrome: the picker lists every catalog path and sensor with its reading, inserts at the caret; phone bottom sheet, desktop popover', async () => {
                const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-robot-picker-'));
                const browser = await h.launch({ tmpDir });
                const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                const openPage = async (width, height) => {
                    const ctx = await browser.newContext();
                    const pg = await h.openPage(browser, ctx, { width, height });
                    await pg.send('Network.setCookie', { name: 'ov_token', value: t.network.signUser(alex), url: t.base, path: '/' });
                    await pg.goto(`${t.base}/panel/${robot.id}/stage`, { maxMs: 10000 });
                    const until = async (expr, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await pg.evaluate(expr); if (v) return v; await wait(40); } return false; };
                    return { pg, ctx, until };
                };
                try {
                    let { pg, ctx, until } = await openPage(1280, 900);
                    try {
                        assert.ok(await until(`document.querySelectorAll('.se-add-chip').length > 0`), 'the editor loaded');
                        await pg.evaluate(`[...document.querySelectorAll('.se-add-chip')].find((b) => b.textContent.includes('Text')).click()`);
                        assert.ok(await until(`!!document.querySelector('.se-sheet textarea.se-input')`), 'the Text sheet opened');
                        await pg.evaluate(`(() => { const el = document.querySelector('.se-sheet textarea.se-input'); el.value = 'Battery: '; el.focus(); el.setSelectionRange(9, 9); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                        await pg.evaluate(`[...document.querySelectorAll('.se-sheet button')].find((b) => b.textContent.trim() === 'Robot data').click()`);
                        assert.ok(await until(`!!document.querySelector('.se-robot-picker')`), 'the desktop picker opened');
                        const view = await pg.evaluate(`(() => { const p = document.querySelector('.se-robot-picker'); const r = p.getBoundingClientRect(); const rows = [...p.querySelectorAll('.se-robot-picker-row')]; return { paths: rows.map((row) => row.dataset.path), values: Object.fromEntries(rows.map((row) => [row.dataset.path, row.querySelector('.se-robot-picker-value').textContent])), pos: getComputedStyle(p).position, inline: [p.style.left, p.style.top], rect: [r.left, r.top, r.right, r.bottom], vw: innerWidth, vh: innerHeight }; })()`);
                        assert.deepStrictEqual(view.paths, pickerPaths, 'the picker list equals the catalog robot paths plus the profile sensors');
                        assert.deepStrictEqual([view.values['robot.battery_percent'], view.values['robot.latency_ms'], view.values['robot.ready.why'], view.values['robot.sensors.signal']], ['72', '12', '—', '—'], 'each row shows its current reading, or — when empty');
                        assert.ok(view.values['robot.sensors.compass'].includes('212') && view.values['robot.sensors.rssi'] === '-54');
                        assert.strictEqual(view.pos, 'fixed');
                        assert.ok(view.inline[0] && view.inline[1], 'desktop: a popover positioned by its button');
                        assert.ok(view.rect[0] >= 0 && view.rect[1] >= 0 && view.rect[2] <= view.vw && view.rect[3] <= view.vh, `desktop popover fits the window (${view.rect})`);
                        await pg.evaluate(`document.querySelector('.se-robot-picker-row[data-path="robot.battery_percent"]').click()`);
                        assert.ok(await until(`!document.querySelector('.se-robot-picker')`), 'a pick closes the picker');
                        const after = await pg.evaluate(`(() => { const el = document.querySelector('.se-sheet textarea.se-input'); return { value: el.value, caret: el.selectionStart }; })()`);
                        assert.deepStrictEqual(after, { value: 'Battery: {robot.battery_percent}', caret: 32 }, 'the pick inserts {robot.path} at the caret');
                        assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                    } finally { await pg.close(); await ctx.dispose(); }

                    ({ pg, ctx, until } = await openPage(390, 844));
                    try {
                        assert.ok(await until(`document.querySelectorAll('.se-add-chip').length > 0`), 'the phone editor loaded');
                        await pg.evaluate(`[...document.querySelectorAll('.se-add-chip')].find((b) => b.textContent.includes('Text')).click()`);
                        assert.ok(await until(`!!document.querySelector('.se-sheet textarea.se-input')`), 'the phone Text sheet opened');
                        await pg.evaluate(`[...document.querySelectorAll('.se-sheet button')].find((b) => b.textContent.trim() === 'Robot data').click()`);
                        assert.ok(await until(`!!document.querySelector('.se-robot-picker')`), 'the phone picker opened');
                        const sheet = await pg.evaluate(`(() => { const p = document.querySelector('.se-robot-picker'); const r = p.getBoundingClientRect(); const rows = [...p.querySelectorAll('.se-robot-picker-row')]; const bt = [...document.querySelectorAll('.se-sheet button')].find((b) => b.textContent.trim() === 'Robot data'); return { paths: rows.map((row) => row.dataset.path), rect: [r.left, r.top, r.right, r.bottom], vw: innerWidth, vh: innerHeight, rowH: rows[0].getBoundingClientRect().height, triggerH: bt.getBoundingClientRect().height, scrollW: document.documentElement.scrollWidth }; })()`);
                        assert.deepStrictEqual(sheet.paths, pickerPaths, 'the phone picker lists the same paths');
                        assert.ok(sheet.rect[0] === 0 && sheet.rect[2] === sheet.vw && Math.abs(sheet.rect[3] - sheet.vh) <= 1 && sheet.rect[1] > 0, `phone: a sheet from the bottom (${sheet.rect} in ${sheet.vw}x${sheet.vh})`);
                        assert.ok(sheet.rowH >= 44, `phone rows are at least 44 px (${sheet.rowH})`);
                        assert.ok(sheet.triggerH >= 44, `the Robot data button is at least 44 px (${sheet.triggerH})`);
                        assert.ok(sheet.scrollW <= sheet.vw, 'no sideways scroll on a phone');
                        assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.text || '')), [], 'no console or CSP errors');
                    } finally { await pg.close(); await ctx.dispose(); }
                } finally {
                    await browser.close();
                    fs.rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
