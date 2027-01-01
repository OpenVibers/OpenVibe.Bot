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

module.exports = { CHOICES, REFUSED, networkFor, needsNetwork, othersMayUse };
