'use strict';
// Live activity on Shared's one live feed (plan 5.1): with openvibe-shared's ov-feed.js on the page the list keeps its
// rows by id (only a new one slides in; the old rows replayed their entrance on every frame), and without it the
// panel paints the list as before. The page loads ov-feed.js only when the pinned Shared has it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const panel = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.js'), 'utf8');
assert.match(panel, /if \(window\.OVFeed\) \{[\s\S]*?window\.OVFeed\.mount\(pbpList,[\s\S]*?pbpFeed\.set\(entries\.map/, 'the feed when the page has it');
assert.match(panel, /pbpTimeouts = timeouts;/, 'decorate reads the latest frame\'s time-outs');
assert.match(panel, /btn\.closest\('\.pbp-row, \.ovfeed-item'\)\.append\(menu\)/, 'the moderator menu opens on a feed row too');

const render = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'render.js'), 'utf8');
assert.match(render, /BROWSER\.includes\('ov-feed\.js'\)/, 'ov-feed.js only when the pinned Shared has it');
assert.match(render, /\[\.\.\.frame, \.\.\.feedScript\(\), '\/panel\/controllers\.js'/, 'before panel.js');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
assert.match(css, /\.pbp-list \.ovfeed-item \{/, 'feed rows look like the old rows');

const files = require('openvibe-shared/files');
assert.ok(Array.isArray(files.BROWSER), 'the Shared file list is there');
console.log(`activity feed: OVFeed when present (pinned Shared ${files.BROWSER.includes('ov-feed.js') ? 'has' : 'does not have yet'} ov-feed.js), the old list otherwise`);
