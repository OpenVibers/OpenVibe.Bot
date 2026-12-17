'use strict';
const assert = require('assert');
const { renderDirectory } = require('../server/web/directory');
const html = String(renderDirectory({ config: { baseUrl: 'https://bot.test' }, listed: [], models: [], signedIn: false }));
assert.ok(html.includes('Sign in to submit a robot'), 'signed-out Submit a robot states the sign-in gate');
assert.ok(!html.includes('>Submit a robot<'), 'no bare Submit a robot for a guest');
console.log('submit-robot-context: ok');
