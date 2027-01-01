'use strict';
// A finished read-aloud answer is not a chat or a list of embeddings.
// This is a pure projection test; command validation and delivery stay separate.
const assert = require('node:assert/strict');
const { computerSummary, aiMeterMeta } = require('../server/realtime');
for (const size of [1, 999, 1000]) {
    const answer = Object.freeze({ model: 'example', input: '🍎'.repeat(size), voice: 'example_voice', speed: 1.25 });
    assert.deepEqual(computerSummary('ai', answer), { model: 'example', speech: true, chars: size });
    assert.deepEqual(aiMeterMeta(answer), { model: 'example', community: false, operation: 'speech' });
}
const chat = { model: 'chat', messages: [{role:'user', content:'hello'}] };
const embed = { model: 'embed', input:['one','two'] };
assert.deepEqual(computerSummary('ai', chat), {model:'chat', messages:1, chars:5});
assert.deepEqual(computerSummary('ai', embed), {model:'embed', embed:true, inputs:2, chars:6});
assert.equal(aiMeterMeta(chat).operation, 'chat');
assert.equal(aiMeterMeta(embed).operation, 'embedding');
console.log('speech metadata: no text or voice in audit, speech distinct from chat and embeddings');
