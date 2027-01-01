'use strict';
// In-memory simulated panel only. A one-frame bump fits between two reports.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const read = p => fs.readFileSync(require.resolve(p), 'utf8');
const world = {
    START: { x: 1, y: 1, heading: 0 }, step: pose => ({ pose, bumped: true }),
    distanceCm: () => 1, line: () => ({}),
};
function local() {
    let frame, publish, time = 0;
    const states = [];
    const window = { OVSimWorld: world };
    const profile = { commands: { drive: { axes: { throttle: [-1,1] } } } };
    vm.runInNewContext(read('../public/try-device'), {
        window, performance: { now: () => time }, setTimeout: f => f(),
        requestAnimationFrame: f => { frame = f; }, setInterval: f => { publish = f; },
        document: { querySelectorAll: () => [], getElementById: id => id === 'panel'
            ? { dataset: { transport: 'local' } } : { textContent: JSON.stringify(profile) } },
    });
    const channel = new window.OVBotLocalSocket('fixture');
    channel.onmessage = event => {
        const m = JSON.parse(event.data);
        if (m.type === 'robot_state') states.push(m.state.telemetry.sim.bumped);
    };
    channel.send(JSON.stringify({type:'join'}));
    publish();
    channel.send(JSON.stringify({type:'command',kind:'drive',value:{throttle:1}}));
    time = 16; frame(); time = 32; frame();
    time = 200; publish(); time = 400; publish();
    return states;
}
async function hosted() {
    let clock = 1000, frame, receive;
    const states = [];
    const ctx = {
        module: {exports:{}}, require: p => p.endsWith('sim-world') ? world : {},
        setInterval(f, ms) { if (ms === 50) frame = f; return {}; }, clearInterval() {}, console,
    };
    vm.runInNewContext(read('../server/sim'), ctx);
    const hub = { isOnline: () => true, detachSim() {}, attachSim(_, hooks) {
        receive = hooks.onFrame;
        return {ready:Promise.resolve(), deliver(m) { if (m.type === 'telemetry') states.push(m.sim.bumped); }};
    }};
    const sim = ctx.module.exports.createSimulator({hub, now:()=>clock, config:{control:{telemetryHz:5}, device:{heartbeatMs:5000}}});
    await sim.attach({ id:'fixture' }, {mapping:{driver:'sim'}});
    clock += 50; frame();
    states.length = 0;
    receive({type:'command', kind:'drive', value:{throttle:1}});
    for (let n=0;n<10;n++) { clock += 50; frame(); }
    sim.stopAll();
    return states;
}
(async () => {
    assert.deepEqual(local(), [false,true,false], 'local view reports one short bump once');
    assert.deepEqual(await hosted(), [true,false], 'hosted view reports one short bump once');
    console.log('sim bumper between reports: local and hosted pass');
})().catch(e=>{console.error(e);process.exitCode=1;});
