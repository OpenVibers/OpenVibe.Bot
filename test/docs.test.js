'use strict';
// The documentation contract (OpenVibe.Contracts scripts/docs-currency.js, roadmap WS-U task 3): the README
// states what the ecosystem needs to know about Bot, and STATUS.json matches the code in the same release.
// The Contracts check runs against this checkout; this test keeps the same rules green in Bot's own suite.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { check, done } = require('./helpers/app');
const { driverForProfile } = require('../server/domain');

const ROOT = path.join(__dirname, '..');
const MANIFEST_REPOSITORY = 'OpenVibers/OpenVibe.Bot';
const STATUS_FIELDS = ['repository', 'stage', 'deployed', 'contracts', 'features', 'updated'];
// The sections docs-currency.js requires of every service README.
const REQUIRED = [
    ['Purpose', /^purpose\b|^what (it|this) is\b/i],
    ['Owns', /^owns\b/i],
    ['Does not own', /^does not own\b|^doesn't own\b/i],
    ['Depends on', /^depends on\b|^dependencies\b/i],
    ['Capabilities', /^capabilities\b|^grants\b|^principal\b/i],
    ['Acceptance', /^acceptance\b|^tests?\b|^testing\b/i],
    ['Security', /^security\b/i],
    ['Deploy', /^deploy|^deployment\b|^running it in production\b|^production\b/i],
];

(async () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const status = JSON.parse(fs.readFileSync(path.join(ROOT, 'STATUS.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

    await check('the README has every section docs-currency.js requires', () => {
        const headings = readme.split('\n').filter((l) => /^##\s+/.test(l)).map((l) => l.replace(/^##\s+/, '').replace(/[`*_]/g, '').trim());
        for (const [label, re] of REQUIRED) assert.ok(headings.some((h) => re.test(h)), `README: no "## ${label}" section`);
    });

    await check('the README names the panel path and the driver mapping the device runbook cites', () => {
        assert.match(readme, /openvibe\.bot\/panel\//, 'README: no openvibe.bot/panel/ URL');
        assert.match(readme, /adeept\.adr036\.mecanum/, 'README: no adeept.adr036.mecanum profile');
        assert.match(readme, /adeept-mecanum/, 'README: no adeept-mecanum installer driver');
        // …and the claims are real: the profile ships, its installer driver is adeept-mecanum, and the panel route exists.
        assert.ok(fs.existsSync(path.join(ROOT, 'server/profiles/adeept.adr036.mecanum.json')), 'no adeept.adr036.mecanum profile file');
        assert.strictEqual(driverForProfile('adeept.adr036.mecanum'), 'adeept-mecanum');
        assert.match(fs.readFileSync(path.join(ROOT, 'server/web/routes.js'), 'utf8'), /r\.get\('\/panel\/:id'/, 'no GET /panel/:id route');
    });

    await check('STATUS.json has the required fields and the manifest repository', () => {
        for (const f of STATUS_FIELDS) assert.ok(status[f] !== undefined, `STATUS.json: no "${f}"`);
        assert.strictEqual(status.repository, MANIFEST_REPOSITORY);
        assert.ok(status.features.length > 0, 'STATUS.json: features is empty');
    });

    await check('STATUS.json names the openvibe-contracts tag package.json pins', () => {
        const spec = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }['openvibe-contracts'];
        // GitHub's tag tarball (refs/tags/vX.Y.Z) or our forge's (archive/vX.Y.Z.tar.gz, the pin bot's default since Shared 4.284.0).
        const m = /refs\/tags\/(v\d+\.\d+\.\d+)/.exec(spec) || /\/archive\/(v\d+\.\d+\.\d+)\.tar\.gz$/.exec(spec) || /^\^?~?(\d+\.\d+\.\d+)$/.exec(spec);
        assert.ok(m, `package.json does not pin a tag for openvibe-contracts: ${spec}`);
        assert.ok(String(status.contracts).includes(m[1]), `STATUS.json: contracts "${status.contracts}", package.json pins ${m[1]}`);
    });

    await check('STATUS.json was refreshed with the newest package.json change', () => {
        let changed;
        try {
            // A shallow checkout (CI's pull request merge, depth 1) has one commit, dated the day CI ran, which "changed"
            // every file: a PR opened the day after STATUS.json's date failed here though it never touched package.json
            // (Bot #588, 12-03). Only a full history says when package.json changed.
            const shallow = execFileSync('git', ['-C', ROOT, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
            changed = shallow ? '' : execFileSync('git', ['-C', ROOT, 'log', '-1', '--format=%cI', '--', 'package.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().slice(0, 10);
        } catch { changed = ''; }   // no git (a tarball): the Contracts check has the same limit
        if (changed) assert.ok(String(status.updated).slice(0, 10) >= changed, `STATUS.json: updated ${status.updated}, package.json changed ${changed}`);
    });

    done();
})();
