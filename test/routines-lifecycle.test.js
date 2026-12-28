'use strict';
// Hold setup at an explicit boundary: overlapping requests must share one robot reservation.
const assert = require('assert');
const { check, done } = require('./helpers/app');
const { createRoutines } = require('../server/routines');

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

function fixture({ lookup, startError = null, commandError = null } = {}) {
    const robot = { id: 'robot_one', owner_subject: 'owner' };
    const steps = [{ kind: 'drive', value: {}, seconds: 0 }];
    const entered = deferred();
    const command = deferred();
    const finished = [];
    const sent = [];
    const db = {
        maybe: async (_sql, [id]) => ({ id, robot_id: robot.id, steps }),
        query: async (_sql, args) => {
            if (args[2] === 'running') {
                if (startError) { const error = startError; startError = null; throw error; }
            } else finished.push(args[1]);
        },
    };
    const routines = createRoutines({
        db,
        domain: { robots: { get: async () => { entered.resolve(); return lookup ? lookup(robot) : robot; } } },
        hub: { operatorCommand: async (...args) => {
            sent.push(args);
            await command.promise;
            if (commandError) throw commandError;
            return { result: 'ack' };
        } },
        log: { warn() {} },
        tickMs: 0,
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    return { robot, steps, entered, command, routines, finished, sent, settle };
}

(async () => {
    await check('overlapping saved routines admit one run while robot lookup is pending', async () => {
        const lookup = deferred();
        const f = fixture({ lookup: async (robot) => { await lookup.promise; return robot; } });
        const first = f.routines.run('routine_one');
        await f.entered.promise;
        const second = f.routines.run('routine_two');
        lookup.resolve();
        try {
            assert.deepStrictEqual(await Promise.all([first, second]), [true, false]);
            assert.strictEqual(f.sent.length, 1, 'only the admitted routine sends a command');
        } finally { f.command.resolve(); await f.settle(); }
        assert.strictEqual(f.routines.isRunning(f.robot.id), false);
    });

    await check('a pending saved routine also excludes immediate agent steps', async () => {
        const lookup = deferred();
        const f = fixture({ lookup: async (robot) => { await lookup.promise; return robot; } });
        const first = f.routines.run('routine_one');
        await f.entered.promise;
        const steps = f.routines.runSteps(f.robot, f.steps, { principal: {}, subject: 'owner' });
        f.command.resolve();
        try {
            await assert.rejects(steps, (e) => e.status === 409 && e.code === 'bot.routine_busy');
            assert.strictEqual(f.sent.length, 0, 'the blocked steps send nothing');
        } finally { lookup.resolve(); await first; await f.settle(); }
    });

    await check('a failed start write releases the robot and the next routine can run', async () => {
        const f = fixture({ startError: new Error('start write unavailable') });
        await assert.rejects(f.routines.run('routine_one'), /start write unavailable/);
        assert.strictEqual(f.routines.isRunning(f.robot.id), false, 'setup failure must not leave the robot busy');
        assert.strictEqual(f.sent.length, 0);
        f.command.resolve();
        assert.strictEqual(await f.routines.run('routine_two'), true);
        await f.settle();
        assert.deepStrictEqual(f.finished, ['done']);
        assert.strictEqual(f.routines.isRunning(f.robot.id), false);
    });

    await check('a missing robot or failed lookup releases the setup reservation', async () => {
        for (const lookup of [async () => null, async () => { throw new Error('lookup unavailable'); }]) {
            const f = fixture({ lookup });
            try { assert.strictEqual(await f.routines.run('routine_one'), false); }
            catch (e) { assert.match(e.message, /lookup unavailable/); }
            assert.strictEqual(f.routines.isRunning(f.robot.id), false);
            assert.strictEqual(f.sent.length, 0);
        }
    });

    await check('a command failure records a stopped result and releases the running robot', async () => {
        const f = fixture({ commandError: new Error('device disconnected') });
        f.command.resolve();
        assert.strictEqual(await f.routines.run('routine_one'), true);
        await f.settle();
        assert.deepStrictEqual(f.finished, ['stopped: device disconnected']);
        assert.strictEqual(f.routines.isRunning(f.robot.id), false);
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
