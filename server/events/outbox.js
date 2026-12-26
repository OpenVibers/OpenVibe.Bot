'use strict';

/**
 * Bot → OpenVibe.Events through the openvibe-sdk transactional outbox (ADR-004).
 *
 *   bot.robot.online      a device authenticated and is serving its robot
 *   bot.robot.offline     no heartbeat within 2 missed intervals + the grace window
 *   bot.command.refused   the gate refused a command (role, allowlist, limits, policy, cooldown)
 *
 * emitIn(t, …) runs inside the transaction that makes the change, so an event exists if and only if its
 * change committed. The relay publishes with Bot's service token (events.event.publish) only when
 * EVENTS_URL and OV_OAUTH_CLIENT_SECRET are set; otherwise rows wait in bot_event_outbox. Payloads carry
 * ids, kinds and results only — never a credential, a pairing code or a publish key.
 */
const { createServiceOutbox } = require('openvibe-sdk/events');

const TABLE = 'bot_event_outbox';   // migrations/0001_bot.sql
const ACTOR = { type: 'service', id: 'bot' };
const ENVELOPE = { actor: ACTOR, visibility: 'internal', priority: 'important' };

let sharedOutbox = null;   // the app's outbox, bound by createBotOutbox for emitters outside the domain

function createBotOutbox({ db, config, fetchImpl, now, log = console }) {
    const outbox = createServiceOutbox({
        db,
        source: 'bot',
        table: TABLE,
        eventsUrl: config.events.url,
        networkInternalUrl: config.network.internalUrl,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        intervalMs: config.events.intervalMs,
        log,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        ...(now ? { now } : {}),
    });
    sharedOutbox = outbox;
    return outbox;
}

/**
 * One anonymous ai.activity count for Network's rollups (plan-ai-activity-1217), inside the caller's
 * transaction. The payload is the Contracts ai.activity@1 shape and nothing more: kind, site, the
 * minute, counts, and actor — null here because Bot cannot verify Network's consent switches (a
 * future consumer rechecks consent itself). A no-op until the app binds its outbox.
 */
async function emitActivityIn(t, payload) {
    if (!sharedOutbox) return;
    // Actor and subject are Bot itself, never the job: Events refuses anything else for ai.activity (events.activity_metadata).
    await sharedOutbox.emitIn(t, { ...ENVELOPE, priority: 'low', event_type: 'ai.activity', subject: ACTOR, payload });
}

module.exports = { createBotOutbox, emitActivityIn, TABLE, ACTOR, ENVELOPE };
