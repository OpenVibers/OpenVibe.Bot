'use strict';

/**
 * Account export and deletion → Bot (ADR-033; openvibe-sdk/account-data). What Bot holds about a person:
 *
 *   their robots        each removed the way its owner would remove it (domain.robots.remove: the robot's OpenRestream
 *                       stream key is revoked and its stream archived, then the row goes, and with it, by
 *                       ON DELETE CASCADE, its pairing codes, operators, queue, local profile and Live conversion).
 *                       Its command history goes too, and a device that served only their robots is revoked
 *                       (domain.devices.revoke): run jobs reference devices and are billing records, so the device
 *                       row stays, revoked, without its name.
 *   elsewhere           their operator role and queue place on other people's robots go; their id leaves other
 *                       robots' command history (operator_subject), pairing codes and invitations; the steps an agent
 *                       drove for them (robot_agent_steps) go.
 *   their machines      the worker machines they added (no robot, plan T14/T16) are exported, then revoked and kept
 *                       without a name or an owner (run jobs reference them).
 *   kept                run jobs they started: usage seconds reported to Billing, counted as retained.
 *
 * Nothing exported is a secret: device credentials and publish keys are stored as hashes and never exported.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');

const anonymize = { anonymize: {} };

const TABLES = [
    { table: 'robot_operators', subject: 'subject', file: 'operating.json', columns: ['robot_id', 'role', 'created_at'] },
    { table: 'robot_queue', subject: 'subject', file: null },
    { table: 'command_audit', subject: 'operator_subject', file: 'commands.json', columns: ['robot_id', 'kind', 'result', 'reason', 'at'], order: 'at', erase: anonymize },
    // The commands an agent drove for them, as agent-stream steps (server/agent-steps.js): exported, and erased with the
    // account (a "Say" title carries their words; the table has no link to robots, so nothing else removes them).
    { table: 'robot_agent_steps', subject: 'subject_id', file: 'agent-steps.json', columns: ['robot_id', 'agent_stream_id', 'kind', 'title', 'status', 'reason', 'value', 'at'], order: 'at' },
    { table: 'pairing_codes', subject: 'created_by', file: null, erase: anonymize },
    { table: 'robot_operators', subject: 'added_by', file: null, erase: anonymize },
    // Sole control names the person it admits and who granted it; the audit names the actor and the subject. Both are
    // authority records, not secrets: on deletion the person's id leaves them, the rest of the record stays.
    { table: 'robot_operator_control', subject: 'sole_subject', file: null, erase: anonymize },
    { table: 'robot_operator_control', subject: 'sole_by', file: null, erase: anonymize },
    { table: 'robot_operator_audit', subject: 'subject', file: null, erase: anonymize },
    { table: 'robot_operator_audit', subject: 'actor_subject', file: null, erase: anonymize },
    // People's own crowd mixers (plan §H2 stage 3): their code, exported; erased with the account.
    { table: 'crowd_mixers', subject: 'created_by', file: 'crowd-mixers.json', columns: ['robot_id', 'name', 'description', 'source', 'gallery_listing_id', 'remix_of', 'created_at', 'updated_at'], order: 'created_at' },
    // The stage (server/stage): the elements and pictures a robot's owner made (exported; they go with the robot), and a
    // player's kept progress in someone's game (exported; erased with the account).
    { table: 'stage_elements', subject: 'created_by', file: 'stage-elements.json', columns: ['robot_id', 'kind', 'name', 'props', 'place', 'visible', 'enabled', 'code', 'created_at', 'updated_at'], order: 'created_at' },
    { table: 'stage_assets', subject: 'created_by', file: 'stage-pictures.json', columns: ['robot_id', 'id', 'name', 'mime', 'width', 'height', 'size', 'created_at'], order: 'created_at' },
    { table: 'stage_saves', subject: 'subject', file: 'game-progress.json', columns: ['element_id', 'data', 'updated_at'], order: 'updated_at' },
    { table: 'live_conversions', subject: 'owner_subject', file: null },
    // A device's request to be added (server/claims.js): who approved or denied it. Short-lived; erased with the account.
    { table: 'device_claims', subject: 'owner_subject', file: null },
    { table: 'run_jobs', subject: 'subject', value: (usr) => [usr, `user:${usr}`], file: 'run-jobs.json', columns: ['id', 'class', 'state', 'wall_ms', 'exit_reason', 'created_at', 'finished_at'], erase: { keep: 'usage seconds reported to Billing' } },
    // The inline input copy of a job not yet answered (a 10 s piece of their voice, server/jobs/input-refs.js): never
    // exported (it lives minutes and the job names its ref); erased with the account, and the job is then not sent again.
    { table: 'run_job_inputs', subject: 'subject', value: (usr) => [usr, `user:${usr}`], file: null },
    // Community robot profiles: the person's own submissions are exported; on deletion the ones still waiting, refused or
    // withdrawn go (extraErase) and an approved one stays in the catalogue, authorless (robots may use it).
    { table: 'profile_submissions', subject: 'submitter_subject', file: 'robot-submissions.json', columns: ['profile_id', 'profile_version', 'profile', 'driver_url', 'guide_url', 'license', 'notes', 'status', 'review_note', 'created_at'], order: 'created_at', erase: { keep: 'approved profiles stay in the catalogue, authorless (extraErase)' } },
    { table: 'profile_submissions', subject: 'reviewed_by', file: null, erase: anonymize },
    // Their own machines that run their jobs (plan T14/T16): exported here; revoked and made nameless and ownerless in
    // extraErase (run jobs reference the device rows and are billing records). What the machine's coding agents last
    // reported (fleet, fleet_at; Codes C9c) is theirs too: labels, numbers and times only, never a key or a token.
    { table: 'devices', subject: 'owner_subject', file: 'machines.json', columns: ['id', 'name', 'kind', 'agent_version', 'created_at', 'last_seen', 'revoked_at', 'fleet', 'fleet_at'], order: 'created_at', erase: { keep: 'revoked and made ownerless in extraErase' } },
];

async function extraExport(db, subject) {
    const robots = await db.many(`SELECT id, name, profile_id, profile_version, access_policy, limits, created_at, updated_at FROM robots
        WHERE owner_subject = $1 ORDER BY created_at DESC`, [subject]);
    if (!robots.length) return [];
    const ids = robots.map((r) => r.id);
    const routines = await db.many('SELECT robot_id, name, source, trigger, enabled, created_at FROM robot_routines WHERE robot_id = ANY($1::text[]) ORDER BY created_at', [ids]);
    const hooks = await db.many('SELECT robot_id, url, events, created_at FROM robot_webhooks WHERE robot_id = ANY($1::text[]) ORDER BY created_at', [ids]);
    // Their RobotStreamer connections (server/robotstreamer): the account name and buttons, never the sealed token.
    const rs = await db.many('SELECT robot_id, rs_user, rs_robot_id, rs_robot_name, buttons, created_at FROM robotstreamer_links WHERE robot_id = ANY($1::text[]) ORDER BY created_at', [ids]);
    return [{ name: 'robots.json', content: robots },
        ...(routines.length ? [{ name: 'robot-routines.json', content: routines }] : []),
        ...(hooks.length ? [{ name: 'robot-webhooks.json', content: hooks }] : []),
        ...(rs.length ? [{ name: 'robot-robotstreamer.json', content: rs }] : [])];
}

/** The account-data handle over Bot's domain (server/domain: robots.remove, devices.revoke). */
function create({ domain, log = console } = {}) {
    async function extraErase(t, subjects, counts) {
        // Their worker machines: revoked (the link closes as the device is next seen), then the row keeps no name or owner.
        const machines = await t.many('SELECT id FROM devices WHERE owner_subject = ANY($1::text[]) AND revoked_at IS NULL', [subjects]);
        for (const d of machines) await domain.devices.revoke(d.id);
        // (The table map's `devices` entry already counts them as retained.)
        // Nor what its agents had left: plan windows and credit balances are the person's (Codes C9c, plan card 59).
        await t.exec('UPDATE devices SET owner_subject = NULL, name = NULL, fleet = NULL, fleet_at = NULL WHERE owner_subject = ANY($1::text[])', [subjects]);
        // A submission that never reached the catalogue is the person's alone; an approved one stays, without its author.
        counts.add(counts.erased, 'profile_submissions', await t.exec("DELETE FROM profile_submissions WHERE submitter_subject = ANY($1::text[]) AND status <> 'approved'", [subjects]));
        await t.exec("UPDATE profile_submissions SET submitter_subject = NULL WHERE submitter_subject = ANY($1::text[])", [subjects]);
        const robots = await t.many('SELECT id FROM robots WHERE owner_subject = ANY($1::text[])', [subjects]);
        const ids = robots.map((r) => r.id);
        if (ids.length) {
            // Devices that served only these robots: revoked (run jobs reference them), and their name goes, and so does
            // what their agents last reported (plan windows and credit balances): the robot owner's, like a worker's above.
            const devices = await t.many(`SELECT id FROM devices WHERE revoked_at IS NULL AND jsonb_array_length(robot_ids) > 0
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(robot_ids) r WHERE NOT (r = ANY($1::text[])))`, [ids]);
            for (const d of devices) await domain.devices.revoke(d.id);
            counts.add(counts.retained, 'devices', devices.length);
            await t.exec(`UPDATE devices SET name = NULL, fleet = NULL, fleet_at = NULL WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(robot_ids) r WHERE NOT (r = ANY($1::text[])))
                AND jsonb_array_length(robot_ids) > 0`, [ids]);
            counts.add(counts.erased, 'command_audit', await t.exec('DELETE FROM command_audit WHERE robot_id = ANY($1::text[])', [ids]));
            counts.add(counts.erased, 'robot_operator_audit', await t.exec('DELETE FROM robot_operator_audit WHERE robot_id = ANY($1::text[])', [ids]));
            // Each robot the way its owner would remove it (OpenRestream key revoked first; a refusal there rolls this back and
            // Events retries).
            for (const id of ids) await domain.robots.remove(id);
            counts.add(counts.erased, 'robots', ids.length);
        }
    }
    return createAccountData({ db: domain.db, service: 'bot', tables: TABLES, extraExport, extraErase, log });
}

module.exports = { create, TABLES, TOPICS };
