'use strict';
/**
 * Whose jobs may use a machine's internet connection (`devices.network_for`), its owner's choice on openvibe.link/machines.
 * Sites a job opens see the address of the connection it goes out through, and most machines stand in someone's home.
 *
 *   owner     only the owner's own jobs get a network there. Another person's job that asks for one (`net` public or
 *             openvibe-only, platform.job@1) is refused when it is handed out; one that asks for none still runs there,
 *             with no network (the Link's default). Another person's desk is never leased there: a desk browses.
 *   everyone  anyone's job that the machine takes may use it: a machine in a data centre.
 *
 * Unset is `owner`, except a rented machine (paired for Run's compute owner, marked official by svc:run): it stands in a
 * data centre and is `everyone` from its first minute (domain bindNode writes it; an older rental reads so here).
 */
const CHOICES = Object.freeze(['owner', 'everyone']);
const REFUSED = 'This machine\u2019s internet connection is only for its owner\u2019s jobs.';

/** The machine's choice, or its default when it has none. → 'owner' | 'everyone' */
function networkFor(device) {
    if (device && CHOICES.includes(device.network_for)) return device.network_for;
    return device && device.official_by === 'svc:run' ? 'everyone' : 'owner';
}

/** Whether a job asks for a network (platform.job@1 `net`; absent, deny and none are no network). */
const needsNetwork = (job) => !!(job && (job.net === 'public' || job.net === 'openvibe-only'));

/** Whether another person's work that needs the network may go out through this machine's connection. */
const othersMayUse = (device) => networkFor(device) === 'everyone';

/**
 * Desks through an OpenVibe exit (EXITNET, owner-asks cloud-browsers-0101; BOT_DESKS_THROUGH_EXIT, off by default). With
 * it on, a machine kept "only for its owner's jobs" may still lend a desk to another person when Network's plan for that
 * desk's session goes out through an OpenVibe exit (Network server/link/exit.js), never through the machine's own line.
 * Bot asks Network at the lease and again at every use (api/desk-leases.js), for that session, machine and desk only.
 *
 * A browser desk in the Link's sandbox reaches nothing but its Network plan's bridge. A whole desktop runs other programs
 * too, so it goes only where the Link says its sandbox gives every program there nothing but that bridge: describe
 * desk.desktop_egress 'plan'. Without that the machine lends browsers only.
 */
const viaExitKinds = (desk) => (desk && desk.desktop_egress === 'plan' ? ['browser', 'desktop'] : ['browser']);

/**
 * Whether Network's plan for one desk goes out through an OpenVibe exit: the plan of this very session, machine and desk,
 * marked exit-only, its main route an exit, and no site rule that goes direct (a rule may wait, or use the person's own
 * machine: never the host's line). Anything else, a missing field or another shape included, is no.
 */
function throughExit(plan, { session, machine, desk }) {
    if (!plan || typeof plan !== 'object') return false;
    if (plan.session_id !== session || plan.machine !== machine || plan.desk !== desk) return false;
    if (plan.exit_only !== true || plan.mode !== 'link' || plan.exit !== true) return false;
    const routes = plan.routes === undefined ? [] : plan.routes;
    return Array.isArray(routes) && routes.every((r) => r && (r.mode === 'link' || r.mode === 'wait'));
}

module.exports = { CHOICES, REFUSED, networkFor, needsNetwork, othersMayUse, viaExitKinds, throughExit };
