'use strict';
// The owner's switches on a robot's page (12-07, the owner: "make it easier to toggle controls or stop them from
// openvibe.bot so that i dont have to keep asking you to turn driver motors or other shit off"; their decision: robots
// drive for viewers only during a show, with the owner there).
//
//   Show off                  → private: only the owner and the people they added drive; viewers' wheels are locked.
//   Show on, viewers watch    → invite: the owner, Mods and Operators drive; viewers watch.
//   Show on, viewers drive    → the way viewers drove last time (crowd, or taking turns), crowd if never set.
//   Stop everything           → the show ends, the robot goes private, and a halt goes to it at once.
//
// The switches are kept in the robot's limits (show, show_policy) beside its other settings, which they never touch.

const OPEN = ['queue', 'crowd'];

const limitsOf = (robot) => (typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {}));

/** The switches as the owner sees them. */
function switchesOf(robot) {
    const limits = limitsOf(robot);
    const open = OPEN.includes(robot.access_policy);
    return {
        show: open || limits.show === true,
        viewers_drive: open,
        viewer_style: open ? robot.access_policy : (OPEN.includes(limits.show_policy) ? limits.show_policy : 'crowd'),
        access_policy: robot.access_policy,
    };
}

/** The access policy for a pair of switches. */
function policyFor(show, viewers, style) {
    if (!show) return 'private';
    return viewers ? style : 'invite';
}

async function halt(hub, robot, subject) {
    if (!hub || typeof hub.operatorCommand !== 'function') return { result: 'refused', code: 'bot.unavailable' };
    try {
        return await hub.operatorCommand(robot.id, { kind: 'user', sub: subject }, subject,
            { id: `stop_${Date.now().toString(36)}`, kind: 'halt', value: {} });
    } catch (e) {
        return { result: 'refused', code: 'bot.unavailable', reason: String((e && e.message) || e).slice(0, 120) };
    }
}

/**
 * Set the switches (only those given). Viewers who lose the controls get a halt, so nothing keeps moving on a
 * viewer's last command. → { switches, halted }
 */
async function setSwitches({ domain, hub }, robot, want, actor) {
    const cur = switchesOf(robot);
    const show = typeof want.show === 'boolean' ? want.show : cur.show;
    const viewers = show && (typeof want.viewers_drive === 'boolean' ? want.viewers_drive : cur.viewers_drive);
    const policy = policyFor(show, viewers, cur.viewer_style);
    const limits = { ...limitsOf(robot), show, show_policy: cur.viewer_style };
    const updated = await domain.robots.update(robot.id, { access_policy: policy, limits }, actor);
    if (hub && typeof hub.refreshConfig === 'function') await hub.refreshConfig(robot.id).catch(() => null);
    const halted = cur.viewers_drive && !viewers ? await halt(hub, robot, actor.subject) : null;
    return { switches: switchesOf(updated || { ...robot, access_policy: policy, limits }), halted };
}

/** Stop everything: the show ends, the robot goes private, and it halts now. → { switches, halted } */
async function stopEverything({ domain, hub }, robot, actor) {
    const cur = switchesOf(robot);
    const limits = { ...limitsOf(robot), show: false, show_policy: cur.viewer_style };
    const updated = await domain.robots.update(robot.id, { access_policy: 'private', limits }, actor);
    if (hub && typeof hub.refreshConfig === 'function') await hub.refreshConfig(robot.id).catch(() => null);
    const halted = await halt(hub, robot, actor.subject);
    return { switches: switchesOf(updated || { ...robot, access_policy: 'private', limits }), halted };
}

module.exports = { switchesOf, policyFor, setSwitches, stopEverything };
