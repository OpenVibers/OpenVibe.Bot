'use strict';
// The LOOI page says the same systems everywhere (12-16, Codex's UI note #1378: the overview said Windows, macOS or Linux,
// step 1 said a Windows PC). The bridge runs on all three (OpenVibe.Link docs/hardware-looi.md); Windows needs the
// signed-in-session install for Bluetooth.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { MODELS } = require('../server/web/directory');
const looi = MODELS.looi;
const words = JSON.stringify(looi);
assert.ok(words.includes('Windows, macOS or Linux'), 'every system the bridge runs on');
assert.ok(!/from a Windows PC/.test(words), 'not Windows alone');
assert.ok(/signed-in session/.test(words), 'and the one Windows step');
const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'profiles', 'looi.json'), 'utf8'));
assert.ok(profile.description.includes('Windows, macOS or Linux'), 'the profile says the same');
console.log('looi-bridge-systems: the LOOI page says Windows, macOS or Linux everywhere');
