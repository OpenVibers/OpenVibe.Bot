'use strict';
// Pure service policy for an already identified owner. No pairing or device interaction.
const assert = require('node:assert/strict');
const { offersSpeech } = require('../server/machine-ai');
const value = { model: 'read', input: 'The answer.', voice: 'example' };
const profile = { speech:true, models:['read'], voices:['example'], offer:{enabled:true} };
assert.equal(offersSpeech(profile, value), true, 'matching private speech offer');
assert.equal(offersSpeech(profile, {...value, speed:1.5}), true);
for (const ai of [null, {}, {...profile,speech:false}, {...profile,models:[]}, {...profile,voices:[]}]) {
    assert.equal(offersSpeech(ai, value), false, 'no private offer');
}
assert.equal(offersSpeech({...profile, models:['community/read']}, {...value,model:'community/read'}), false, 'never on the shared offer');
assert.equal(offersSpeech(profile, {...value,voice:'unknown'}), false);
assert.equal(offersSpeech(profile, {...value,model:'other'}), false);
console.log('owner speech: only the explicitly offered private model and voice');
