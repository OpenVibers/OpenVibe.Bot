'use strict';

/**
 * OpenVibe.Bot domain (ADR-043): robots, devices, pairing, operators, the command audit, the timed turn
 * queue and the control gate. Everything here is database-backed and testable without a socket; the
 * realtime layer (server/realtime.js) owns the live connections and calls into this.
 *
 * A robot (rob_…) is what the owner shares; a device (dev_…) is a running agent attached to one or more
 * robots, holding one rotatable, revocable credential (32 random bytes, stored hashed, shown once). The
 * gate applies, in order: the robot exists, its profile takes the command kind, the caller's role, the
 * per-role command allowlist, the access policy (private/invite: owner + operators; queue: the active
 * turn holder too), the device being online (commands are never queued), cooldowns and the per-turn
 * budget, and finally builds the value from the profile's `commands` (names, shapes, ranges, clamped by
 * the owner's limits). `halt` passes the allowlist, cooldowns and the budget: a Stop is never refused to
 * someone who may drive. Every decision — allowed or refused — is audited.
 */
const {
    BotError, fail, prefixedId, iso, token, hashSecret, secretEquals, json, text, storable, isRobotId,
} = require('../util');
const { getProfile, validateProfile, reservedKeyReason } = require('../profiles');
const machineRoles = require('../machine-roles');
const { withoutUses } = require('../machine-ai');   // a device's capabilities leave without the ai plugin's raw uses (AW-03)
const { ENVELOPE } = require('../events/outbox');
/** A person's subject (the owner a worker machine's pairing names). */
const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const DEFAULT_ALLOW = {
    owner: ['drive', 'actuator', 'ptz', 'say', 'display', 'button', 'point', 'headlight', 'setting', 'halt'],
    mod: ['drive', 'actuator', 'ptz', 'say', 'display', 'button', 'point', 'headlight', 'setting', 'halt'],
    operator: ['drive', 'actuator', 'ptz', 'say', 'display', 'button', 'point', 'headlight', 'halt'],
    queue: ['drive', 'button', 'point', 'halt'],
    // Crowd control (plan §H2): what the crowd's one mixed command may be. A crowd member never sends a command of
    // their own (realtime.js makes their drive an input for the mixer), and has no halt: stopping is the owner's,
    // a Mod's or an Operator's.
    // 12-01 (the owner: "its still not letting me pan the camera around when not logged in"): and the head's look
    // (an actuator named pan, tilt or head; realtime.js crowdLook refuses any other), straight through, never mixed.
    crowd: ['drive', 'actuator'],
};
const POLICIES = ['private', 'invite', 'queue', 'crowd'];
// custom: the owner's own mixer (plan §H2 stage 3, server/crowd/custom.js), named by limits.crowd.mixer.
const CROWD_STYLES = ['tug', 'last', 'mixed', 'custom'];
const KINDS = new Set(['drive', 'actuator', 'ptz', 'say', 'display', 'button', 'point', 'headlight', 'setting', 'halt']);
const MOTION = new Set(['drive', 'actuator', 'ptz']);
const CONTROL_ROLES = new Set(['owner', 'mod', 'operator', 'queue']);
const OPERATOR_ROLES = new Set(['owner', 'mod', 'operator', 'viewer']);
/**
 * A profile's robot settings (its open `mapping.settings`, like LOOI's speed stage, mode and yaw limit): what the
 * `setting` kind may change, each `{ label, options }` or `{ label, action: true }` (a one-off like "Set center here"),
 * with `owner_only` naming the options only the owner may pick. Null when the profile has none.
 */
const settingsOf = (profile) => {
    const s = profile && profile.mapping && profile.mapping.settings;
    return s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).length ? s : null;
};
// Drive axes the owner's max_turn caps; every other drive axis is capped by max_speed.
const TURN_AXES = new Set(['steer', 'rotation']);
// The older drive names, still read for the axis they stand for.
const AXIS_ALIASES = { throttle: 'speed', steer: 'turn' };
// A display image rides a 64 KB control frame, so its base64 stays well under that.
const MAX_IMAGE_B64 = 48 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// Crockford base32: no I, L, O or U, so a code read aloud cannot be mistyped into another.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const normaliseCode = (s) => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[ILO]/g, (c) => ({ I: '1', L: '1', O: '0' }[c]));
function newCode() {
    const b = require('crypto').randomBytes(8);
    let s = '';
    for (let i = 0; i < 8; i++) s += CROCKFORD[b[i] % 32];
    return s;
}
const formatCode = (s) => `${s.slice(0, 4)}-${s.slice(4)}`;
const isCodeShape = (s) => /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s);

// The installer driver a robot's profile needs (OpenVibe Link install/install.sh --driver). Simulated,
// camera and unknown profiles get `none`, the dry-run plugin, which is also the installer's default.
const DRIVER_BY_PROFILE = Object.freeze({
    'adeept.adr036': 'adeept', 'adeept.adr036.mecanum': 'adeept-mecanum', cozmo: 'cozmo', looi: 'looi',
    'ros2.diffdrive': 'ros2', 'ros2.holonomic': 'ros2-holonomic',
});
const driverForProfile = (profileId) => (Object.hasOwn(DRIVER_BY_PROFILE, profileId) ? DRIVER_BY_PROFILE[profileId] : 'none');

const clampNum = (v, lo, hi, d = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

// Scientific pitch: 'A4' is 440 Hz; a sharp (#) or flat (b) after the letter.
const NOTE_SEMITONES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function noteToHz(note) {
    const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(String(note));
    if (!m) return null;
    const semis = NOTE_SEMITONES[m[1].toUpperCase()] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
    return 440 * 2 ** ((12 * (Number(m[3]) + 1) + semis - 69) / 12);
}


function createDomain({ db, config, outbox, link = null, nodes = null, openre = null, webhooks = null, onEvent = null, lanes = null, now = () => Date.now(), log = console }) {
    // Listeners told when a device appears, goes on or offline, changes what it advertises or is revoked (the worker
    // offers Bot reports to Network follow these, server/jobs/offers.js).
    const changeListeners = new Set();
    const onChange = (fn) => { changeListeners.add(fn); return () => changeListeners.delete(fn); };
    const changed = () => { for (const fn of changeListeners) { try { fn(); } catch { /* a listener never breaks the caller */ } } };
    /** The last online state Bot reported to Network for a machine, so a change is reported once. */
    const reportedState = new Map();
    const workerRef = (subject) => `worker:${subject}`;
    // A rented machine (plan S12, 12-13): Run's rental id is ov-<uuid>; its pairing ref names it, and the machine is named it.
    const RENTAL_ID = /^ov-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const rentalRef = (id) => `rental:${id}`;
    // The phone app (plan 2026-11-07 §13.2): its pairing names the person, and its device is kind 'phone'.
    const phoneRef = (subject) => `phone:${subject}`;
    // ── Presenters ────────────────────────────────────────────────────────────────────────────────
    const presentRobot = (r) => (r ? {
        id: r.id, name: r.name, profile_id: r.profile_id, profile_version: r.profile_version,
        access_policy: r.access_policy, limits: json(r.limits, {}), agent_control: !!r.agent_control,
        commissioned: r.commissioned_at ? { at: iso(new Date(r.commissioned_at).getTime()), by: r.commissioned_by || null } : null,
        created_at: iso(new Date(r.created_at).getTime()), updated_at: iso(new Date(r.updated_at).getTime()),
    } : null);
    // A device is presented without any hash: the credential and the publish key are shown once only.
    const presentDevice = (d) => (d ? {
        id: d.id, robot_ids: json(d.robot_ids, []), name: d.name || null, kind: d.kind,
        agent_version: d.agent_version || null, drivers: json(d.drivers, []), capabilities: withoutUses(json(d.capabilities, {})),
        last_seen: d.last_seen ? iso(new Date(d.last_seen).getTime()) : null, revoked_at: d.revoked_at ? iso(new Date(d.revoked_at).getTime()) : null,
        created_at: iso(new Date(d.created_at).getTime()), updated_at: iso(new Date(d.updated_at).getTime()),
    } : null);

    /** A pairing/rotation answer's video fields: the publish key and its WHIP URL (once), or why there is no key. */
    const presentVideo = (r) => (r.publish_key
        ? { publish_key: r.publish_key, ...(r.whip_url ? { whip_url: r.whip_url } : {}) }
        : { video: r.video || 'not_configured' });

    async function emit(t, event_type, subject, payload) {
        await outbox.emitIn(t, { ...ENVELOPE, event_type, subject, payload });
        // The robot's webhooks get it in the same transaction (server/webhooks.js); listeners (the routines' "each time
        // it comes online") hear of it once the transaction has had time to commit.
        const robotId = subject && subject.type === 'robot' ? subject.id : null;
        if (webhooks && robotId) await webhooks.enqueueIn(t, event_type, robotId, payload);
        if (onEvent && robotId) { const tm = setTimeout(() => { try { onEvent(event_type, robotId, payload); } catch (e) { log.warn(`[Bot] event listener: ${e.message}`); } }, 300); if (tm.unref) tm.unref(); }
    }

    // ── Membership and roles ──────────────────────────────────────────────────────────────────────
    async function roleOf(robotId, subject, q = db) {
        if (!subject) return null;
        const r = await q.maybe('SELECT role FROM robot_operators WHERE robot_id = $1 AND subject = $2', [robotId, subject]);
        return r ? r.role : null;
    }
    async function listOperators(robotId) {
        return db.many('SELECT subject, role, added_by, created_at FROM robot_operators WHERE robot_id = $1 ORDER BY created_at', [robotId]);
    }
    async function addOperator(robotId, subject, role, addedBy) {
        if (!OPERATOR_ROLES.has(role)) fail(422, 'bot.invalid_role', 'role must be owner, mod, operator or viewer');
        if (role === 'owner') fail(422, 'bot.invalid_role', 'ownership is not transferred by adding an operator');
        const before = await roleOf(robotId, subject);
        await db.query(
            `INSERT INTO robot_operators (robot_id, subject, role, added_by, created_at) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (robot_id, subject) DO UPDATE SET role = EXCLUDED.role, added_by = EXCLUDED.added_by`,
            [robotId, subject, role, addedBy || null, iso(now())]);
        if (before !== role) membershipChanged(robotId, subject, 'your role on this robot changed');
    }
    async function removeOperator(robotId, subject) {
        const before = await roleOf(robotId, subject);
        await db.query(`DELETE FROM robot_operators WHERE robot_id = $1 AND subject = $2 AND role <> 'owner'`, [robotId, subject]);
        if (before && before !== 'owner') {
            const policy = await operatorPolicy(robotId);
            if (policy.sole_subject === subject) await setSole(robotId, null, subject);
            membershipChanged(robotId, subject, 'you were removed from this robot');
        }
    }
    /**
     * A membership change: the person's live /control sockets on the robot are dropped (so their join
     * re-derives the role) and every panel of the robot is re-broadcast. The one place both the web form
     * routes and the v1 API reach, since both change membership through addOperator/removeOperator.
     */
    function membershipChanged(robotId, subject, reason) {
        if (link && link.dropSubject) link.dropSubject(robotId, subject, reason);
        if (link && link.broadcast) link.broadcast(robotId);
    }

    // ── Operators, Mods and sole control (Maticus's 2026-11-12 LOOI spec) ─────────────────────────
    // The owner always has all of this. A Mod may switch Operators (never Mods or the owner) and grant or
    // clear sole control. Only the owner promotes a Mod. The gate reads `enabled` and `sole_subject` fresh
    // before every command, so a change is immediate with no tray restart.
    const GRANT_ROLES = new Set(['owner', 'mod', 'operator']);

    async function operatorStateOf(robotId, subject, q = db) {
        if (!subject) return null;
        const row = await q.maybe(
            `SELECT m.role, m.enabled, c.sole_subject FROM robot_operators m
             LEFT JOIN robot_operator_control c ON c.robot_id = m.robot_id
             WHERE m.robot_id = $1 AND m.subject = $2`, [robotId, subject]);
        return row ? { role: row.role, enabled: row.enabled !== false, sole: row.sole_subject || null } : null;
    }
    async function operatorPolicy(robotId, q = db) {
        const row = await q.maybe('SELECT sole_subject, sole_by, sole_at FROM robot_operator_control WHERE robot_id = $1', [robotId]);
        return row
            ? { sole_subject: row.sole_subject || null, sole_by: row.sole_by || null, sole_at: row.sole_at ? iso(new Date(row.sole_at).getTime()) : null }
            : { sole_subject: null, sole_by: null, sole_at: null };
    }
    async function listRoster(robotId) {
        const rows = await db.many('SELECT subject, role, enabled, added_by, created_at FROM robot_operators WHERE robot_id = $1 ORDER BY created_at', [robotId]);
        return rows.map((r) => ({ subject: r.subject, role: r.role, enabled: r.role === 'owner' ? true : r.enabled !== false, added_by: r.added_by || null, created_at: iso(new Date(r.created_at).getTime()) }));
    }
    async function auditOperator(entry) {
        const at = iso(entry.at != null ? entry.at : now());
        return db.maybe(
            `INSERT INTO robot_operator_audit (robot_id, actor_subject, actor_kind, actor_role, action, subject, role, value, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9) RETURNING id, at`,
            [entry.robotId, entry.actorSubject || null, entry.actorKind || null, entry.actorRole || null,
                entry.action, entry.subject || null, entry.role || null, JSON.stringify(entry.value || {}), at]);
    }
    async function listOperatorAudit(robotId, { limit = 50 } = {}) {
        const rows = await db.many('SELECT * FROM robot_operator_audit WHERE robot_id = $1 ORDER BY id DESC LIMIT $2', [robotId, Math.min(200, Math.max(1, limit))]);
        return rows.map((r) => ({
            id: Number(r.id), robot_id: r.robot_id, actor_subject: r.actor_subject, actor_kind: r.actor_kind,
            actor_role: r.actor_role, action: r.action, subject: r.subject, role: r.role,
            value: json(r.value, {}), at: iso(new Date(r.at).getTime()),
        }));
    }
    /** Set or clear the one subject sole control admits; null is Everyone. */
    async function setSole(robotId, subject, actor) {
        const at = iso(now());
        if (subject == null) {
            await db.query('DELETE FROM robot_operator_control WHERE robot_id = $1', [robotId]);
            return;
        }
        await db.query(
            `INSERT INTO robot_operator_control (robot_id, sole_subject, sole_by, sole_at, updated_at)
             VALUES ($1, $2, $3, $4, $4)
             ON CONFLICT (robot_id) DO UPDATE SET sole_subject = EXCLUDED.sole_subject,
                sole_by = EXCLUDED.sole_by, sole_at = EXCLUDED.sole_at, updated_at = EXCLUDED.updated_at`,
            [robotId, subject, actor, at]);
    }
    async function setMemberEnabled(robotId, subject, enabled, actor, actorRole, targetRole) {
        await db.query('UPDATE robot_operators SET enabled = $3 WHERE robot_id = $1 AND subject = $2', [robotId, subject, !!enabled]);
        if (!enabled) {
            const policy = await operatorPolicy(robotId);
            if (policy.sole_subject === subject) await setSole(robotId, null, actor);
        }
        await auditOperator({ robotId, actorSubject: actor, actorKind: 'user', actorRole, action: 'operator.toggle', subject, role: targetRole, value: { enabled: !!enabled } });
    }
    async function setMemberRole(robotId, subject, next, actor, role) {
        await db.query('UPDATE robot_operators SET role = $3 WHERE robot_id = $1 AND subject = $2', [robotId, subject, next]);
        await auditOperator({ robotId, actorSubject: actor, actorKind: 'user', actorRole: role, action: 'operator.role', subject, role: next, value: { role: next } });
        membershipChanged(robotId, subject, `your role on this robot is now ${next}`);
    }
    /**
     * One authority change from a panel (/control `operators`). The actor's role is read fresh: a stale socket
     * cannot act on a role it no longer has. Refusals carry a stable code and a plain reason the panel shows.
     */
    // ── Time-outs (12-02, Maticus: "there should be moderation on that too, so you can moderate if somebody's acting up
    // and you can tell that it's them because of the commands. Then you can easily time them out") ──────────────────
    // The owner or a Mod times a person out from the panel's play-by-play: their commands, crowd input and turns are
    // refused until then (the gate below and joinQueue), and a turn they hold or a place in line ends at once. In this
    // process's memory, as the play-by-play is; every time-out is audited. The owner is never timed out; a Mod never
    // times out another Mod.
    const TIMEOUT_MINUTES = [1, 10, 60];
    const timeouts = new Map();   // robot_id → Map(subject → until ms)
    function timedOutUntil(robotId, subject) {
        const m = subject ? timeouts.get(robotId) : null;
        const until = m ? m.get(subject) : 0;
        if (until && until <= now()) { m.delete(subject); return 0; }
        return until || 0;
    }
    async function timeOut({ robotId, actorSubject, subject, minutes }) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        const actorRole = await roleOf(robotId, actorSubject);
        if (actorRole !== 'owner' && actorRole !== 'mod') fail(403, 'bot.mod_limited', 'only the owner or a Mod may time someone out');
        const who = String(subject || '').slice(0, 64);
        if (!who) fail(422, 'bot.invalid_input', 'name the person to time out');
        if (who === actorSubject) fail(422, 'bot.invalid_input', 'you cannot time yourself out');
        if (who === robot.owner_subject) fail(403, 'bot.owner_always_on', 'the owner cannot be timed out');
        const target = await roleOf(robotId, who);
        if (target === 'mod' && actorRole !== 'owner') fail(403, 'bot.mod_limited', 'only the owner times out a Mod');
        const mins = Number(minutes);
        if (mins !== 0 && !TIMEOUT_MINUTES.includes(mins)) fail(422, 'bot.invalid_input', `a time-out is ${TIMEOUT_MINUTES.join(', ')} minutes, or 0 to end it`);
        let m = timeouts.get(robotId);
        if (!m) { m = new Map(); timeouts.set(robotId, m); }
        const until = mins ? now() + mins * 60000 : 0;
        if (until) m.set(who, until); else m.delete(who);
        if (m.size > 1000) m.delete(m.keys().next().value);
        // A turn they hold or a place in line ends now.
        if (until && robot.access_policy === 'queue') await leaveQueue(robotId, who).catch(() => null);
        await auditOperator({ robotId, actorSubject, actorKind: 'user', actorRole, action: until ? 'operator.timeout' : 'operator.timeout_end', subject: who, role: target || null, value: { minutes: mins } });
        return { subject: who, minutes: mins, until: until ? iso(until) : null, crowd: robot.access_policy === 'crowd' };
    }
    function timeoutsOf(robotId) {
        const out = {};
        for (const [subject] of timeouts.get(robotId) || []) { const u = timedOutUntil(robotId, subject); if (u) out[subject] = iso(u); }
        return out;
    }

    async function actOperator({ robotId, actorSubject, action, subject = null, enabled = null, role = null }) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        const actorRole = await roleOf(robotId, actorSubject);
        if (!actorRole) fail(403, 'bot.not_an_operator', 'you have no access to this robot');
        if (!subject && !['sole', 'policy', 'viewer_access'].includes(action)) fail(422, 'bot.invalid_input', 'name the person this change is for');
        const target = subject ? await roleOf(robotId, subject) : null;
        if (subject && !target) fail(404, 'bot.not_an_operator', 'that person is not on this robot');
        if (action === 'toggle') {
            if (actorRole !== 'owner' && actorRole !== 'mod') fail(403, 'bot.mod_limited', 'only the owner or a Mod may switch people on or off');
            if (target === 'owner') fail(403, 'bot.owner_always_on', 'the owner is always on and cannot be switched off');
            if (target !== 'operator' && target !== 'mod') fail(422, 'bot.invalid_input', 'switches are for Operators and Mods');
            if (actorRole === 'mod' && target !== 'operator') fail(403, 'bot.mod_limited', 'Mods switch Operators on or off; only the owner switches Mods');
            if (typeof enabled !== 'boolean') fail(422, 'bot.invalid_input', 'a switch needs on: true or false');
            await setMemberEnabled(robotId, subject, enabled, actorSubject, actorRole, target);
            return { action, subject, enabled, role: target };
        }
        if (action === 'sole') {
            if (actorRole !== 'owner' && actorRole !== 'mod') fail(403, 'bot.mod_limited', 'only the owner or a Mod may change sole control');
            if (subject != null) {
                if (target === 'owner') fail(422, 'bot.invalid_input', 'the owner always overrides; sole control is for a Mod or an Operator');
                if (!GRANT_ROLES.has(target)) fail(422, 'bot.invalid_input', 'sole control is for a Mod or an Operator');
                const state = await operatorStateOf(robotId, subject);
                if (!state || !state.enabled) fail(409, 'bot.operator_off', 'switch that person on before giving them sole control');
            }
            await setSole(robotId, subject == null ? null : subject, actorSubject);
            await auditOperator({ robotId, actorSubject, actorKind: 'user', actorRole, action: 'operator.sole', subject: subject || null, role: target || null, value: subject ? { sole: subject } : { sole: null } });
            return { action, subject: subject || null };
        }
        if (action === 'role') {
            if (actorRole !== 'owner') fail(403, 'bot.owner_only', 'only the owner can promote or demote a Mod');
            if (target === 'operator' && role === 'mod') { await setMemberRole(robotId, subject, 'mod', actorSubject, actorRole); return { action, subject, role: 'mod' }; }
            if (target === 'mod' && role === 'operator') { await setMemberRole(robotId, subject, 'operator', actorSubject, actorRole); return { action, subject, role: 'operator' }; }
            fail(422, 'bot.invalid_input', 'an Operator is promoted to Mod, or a Mod demoted to Operator');
        }
        // The panel accepts no speed, mode or Viewer-access change through this route, for anyone. The owner's own
        // forms remain the only way, and a Mod is told exactly that.
        if (action === 'viewer_access' || action === 'policy') fail(403, 'bot.mod_limited', 'Viewer access is the owner\'s switch');
        fail(422, 'bot.invalid_input', `unknown operators action ${String(action).slice(0, 24)}`);
    }

    // ── Robots ────────────────────────────────────────────────────────────────────────────────────
    async function getRobot(id) {
        return db.maybe('SELECT * FROM robots WHERE id = $1', [id]);
    }
    async function listRobots(owner) {
        return db.many('SELECT * FROM robots WHERE owner_subject = $1 ORDER BY created_at DESC', [owner]);
    }
    async function createRobot({ owner, name, profile_id, access_policy = 'private', limits = {}, installerUrl }) {
        if (String(profile_id).startsWith('local.')) fail(422, 'bot.unknown_profile', 'choose a catalogue profile');
        const profile = await getProfile(db, profile_id);
        if (!profile) fail(422, 'bot.unknown_profile', `no profile ${profile_id}`);
        const cleanName = text(name, 'name', 80);
        if (!cleanName) fail(422, 'bot.invalid_input', 'name is required');
        if (!POLICIES.includes(access_policy)) fail(422, 'bot.invalid_policy', 'access_policy must be private, invite, queue or crowd');
        const id = prefixedId('rob', now());
        const at = iso(now());
        // A Network-minted code comes first, so a Network that does not answer leaves no robot behind.
        const minted = networkPairing() ? await mintOnNetwork(id, owner, installerUrl, driverForProfile(profile.id)) : null;
        const created = await db.tx(async (t) => {
            await t.query(`INSERT INTO robots (id, owner_subject, name, profile_id, profile_version, access_policy, limits, created_at, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)`,
                [id, owner, cleanName, profile.id, profile.version, access_policy, JSON.stringify(cleanLimits(limits)), at]);
            await t.query(`INSERT INTO robot_operators (robot_id, subject, role, added_by, created_at) VALUES ($1, $2, 'owner', $2, $3)`, [id, owner, at]);
            return t.maybe('SELECT * FROM robots WHERE id = $1', [id]);
        });
        const pairing = minted || await createPairingCode(id, owner, installerUrl, created);
        return { robot: created, pairing };
    }
    function cleanLimits(limits = {}) {
        const out = {};
        for (const k of ['max_speed', 'max_turn', 'max_command_ms', 'turn_ms', 'turn_budget', 'cooldown_ms', 'guest_turn_ms', 'turn_speed', 'guest_speed']) {
            const n = Number(limits[k]);
            if (limits[k] != null && Number.isFinite(n) && n >= 0) out[k] = n;
        }
        // Guests (signed out) may take turns on a queue robot: the owner's switch, off unless set.
        if (typeof limits.guest_turns === 'boolean') out.guest_turns = limits.guest_turns;
        // The head's look range (server/look-range.js): what pan and tilt can really reach; commands are clamped into it.
        const look = require('../look-range').clean(limits.look);
        if (look) out.look = look;
        // The owner's show switches on the robot's page (server/owner-switches.js): whether a show is on, and how viewers
        // drive during one (crowd, or taking turns), kept while the robot is private between shows.
        if (typeof limits.show === 'boolean') out.show = limits.show;
        if (limits.show_policy === 'queue' || limits.show_policy === 'crowd') out.show_policy = limits.show_policy;
        // Guests steer a crowd robot (the owner's "Everyone at once", 11-30): kept, unlike the panel's switch for now.
        if (typeof limits.crowd_guests === 'boolean') out.crowd_guests = limits.crowd_guests;
        // The fast lane: followers of the owner's channel, and their subscribers, go first (each the owner's switch).
        if (typeof limits.lane_followers === 'boolean') out.lane_followers = limits.lane_followers;
        if (typeof limits.lane_subscribers === 'boolean') out.lane_subscribers = limits.lane_subscribers;
        // The highest option of a capped setting (LOOI's speed stage) for turns and for guests: { <setting>: <option> }.
        for (const k of ['turn_settings', 'guest_settings']) {
            const v = limits[k];
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                const o = {};
                for (const [name, opt] of Object.entries(v)) if (/^[a-z][a-z0-9_]{0,31}$/.test(name) && (typeof opt === 'string' || Number.isInteger(opt))) o[name] = opt;
                out[k] = o;
            }
        }
        // Crowd control's settings: the style, the window and the viewer speed cap (a fraction of each axis's range).
        if (limits.crowd && typeof limits.crowd === 'object') {
            const c = limits.crowd; const o = {};
            if (CROWD_STYLES.includes(c.style)) o.style = c.style;
            const w = Number(c.window_ms); if (c.window_ms != null && Number.isFinite(w)) o.window_ms = Math.max(50, Math.min(2000, Math.round(w)));
            const cap = Number(c.cap); if (c.cap != null && Number.isFinite(cap)) o.cap = Math.max(0, Math.min(1, cap));
            if (typeof c.mixer === 'string' && /^mix_[0-9A-Za-z_-]{6,64}$/.test(c.mixer)) o.mixer = c.mixer;
            if (o.style === 'custom' && !o.mixer) o.style = 'mixed';
            out.crowd = o;
        }
        if (limits.allow && typeof limits.allow === 'object') {
            out.allow = {};
            for (const role of ['owner', 'mod', 'operator', 'queue']) {
                if (Array.isArray(limits.allow[role])) out.allow[role] = limits.allow[role].filter((k) => KINDS.has(k));
            }
        }
        return out;
    }
    async function updateRobot(id, { name, access_policy, limits }, actor = null) {
        const sets = []; const args = [id];
        if (name !== undefined) { const n = text(name, 'name', 80); if (!n) fail(422, 'bot.invalid_input', 'name cannot be empty'); args.push(n); sets.push(`name = $${args.length}`); }
        if (access_policy !== undefined) { if (!POLICIES.includes(access_policy)) fail(422, 'bot.invalid_policy', 'bad access_policy'); args.push(access_policy); sets.push(`access_policy = $${args.length}`); }
        if (limits !== undefined) {
            // Raising a drive limit above the profile default is the owner's own act, never an operator's, an
            // agent's or an app token's — commissioning is only the first half. Lower values stay settable, and so does a
            // value the owner already raised: the other settings kept in limits (who drives, the crowd, turns) carry it
            // through unchanged (12-02, Maticus, on his own LOOI: choosing who drives answered "only the owner may raise a
            // robot's limits above the profile default").
            const robot = await getRobot(id);
            const row = robot ? await getProfile(db, robot.profile_id, robot.profile_version) : null;
            const pl = (row && row.profile && row.profile.limits) || {};
            const stored = robot ? (typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {})) : {};
            const floor = (k) => Math.max(pl[k] != null ? pl[k] : 1, Number.isFinite(Number(stored[k])) ? Number(stored[k]) : 0);
            const raises = (k) => limits[k] != null && Number(limits[k]) > floor(k);
            const aboveDefault = raises('max_speed') || raises('max_turn');
            if (aboveDefault && (!actor || actor.kind !== 'user' || actor.subject !== robot.owner_subject)) {
                fail(403, 'bot.forbidden', 'only the owner may raise a robot\'s limits above the profile default');
            }
            args.push(JSON.stringify(cleanLimits(limits))); sets.push(`limits = $${args.length}::jsonb`);
        }
        if (!sets.length) return getRobot(id);
        args.push(iso(now()));
        sets.push(`updated_at = $${args.length}`);
        await db.query(`UPDATE robots SET ${sets.join(', ')} WHERE id = $1`, args);
        return getRobot(id);
    }
    /**
     * Commission a robot (safety-relevant): only its owner, as a person, and only with an explicit confirm.
     * It records who and when, and lets effectiveLimits accept max_speed/max_turn above the profile's
     * defaults and up to its ceiling. Operators, agents and services can never do this; the device gets the
     * new config at once. Idempotent: commissioning a commissioned robot writes nothing new.
     */
    async function commissionRobot(robotId, actor, { confirm } = {}) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!actor || actor.kind !== 'user' || actor.subject !== robot.owner_subject) {
            fail(403, 'bot.forbidden', 'only the owner may commission this robot');
        }
        if (confirm !== true) fail(422, 'bot.confirm_required', 'commissioning needs { confirm: true }');
        if (robot.commissioned_at) return robot;
        const at = iso(now());
        await db.query('UPDATE robots SET commissioned_at = $2, commissioned_by = $3, updated_at = $2 WHERE id = $1', [robotId, at, actor.subject]);
        await auditCommand({ robotId, subject: actor.subject, operatorKind: actor.kind, role: 'owner', kind: 'robot.commission', result: 'ack' });
        if (link && link.refreshConfig) await link.refreshConfig(robotId);
        if (link && link.broadcast) link.broadcast(robotId);
        return getRobot(robotId);
    }
    /** Drop a robot back to its profile's defaults at once (the owner only, as a person). */
    async function uncommissionRobot(robotId, actor) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!actor || actor.kind !== 'user' || actor.subject !== robot.owner_subject) {
            fail(403, 'bot.forbidden', 'only the owner may commission this robot');
        }
        if (!robot.commissioned_at) return robot;
        const at = iso(now());
        await db.query('UPDATE robots SET commissioned_at = NULL, commissioned_by = NULL, updated_at = $2 WHERE id = $1', [robotId, at]);
        await auditCommand({ robotId, subject: actor.subject, operatorKind: actor.kind, role: 'owner', kind: 'robot.uncommission', result: 'ack' });
        if (link && link.refreshConfig) await link.refreshConfig(robotId);
        if (link && link.broadcast) link.broadcast(robotId);
        return getRobot(robotId);
    }
    async function localProfile(robotId) {
        return db.maybe('SELECT source_profile_id, profile FROM robot_profiles WHERE robot_id = $1', [robotId]);
    }
    async function saveLocalProfile(robotId, actor, { buttons, point }) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!actor || actor.subject !== robot.owner_subject) fail(403, 'bot.forbidden', 'only the owner may edit buttons');
        const local = await localProfile(robotId);
        const sourceId = local ? local.source_profile_id : robot.profile_id;
        const source = await getProfile(db, sourceId);
        if (!source) fail(422, 'bot.unknown_profile', 'catalogue profile is missing');
        for (const [name, b] of Object.entries(buttons || {})) {
            const why = b.key && reservedKeyReason(b.key, source.profile);
            if (why) fail(422, 'bot.invalid_input', `${b.key}: ${why}; give ${name} another key`);
        }
        // Profile IDs are lowercase by contract; robot ULIDs are uppercase.
        const id = `local.${robotId.toLowerCase()}`;
        const base = source.profile;
        const commands = { ...base.commands };
        delete commands.button; delete commands.point;
        const widgets = base.widgets.filter((w) => w.type !== 'buttons' && w.type !== 'video_click');
        if (buttons && Object.keys(buttons).length) {
            commands.button = { names: buttons };
            widgets.push({ type: 'buttons', command: { kind: 'button' } });
        }
        if (point) {
            commands.point = point.cooldown_ms == null ? {} : { cooldown_ms: point.cooldown_ms };
            if (!widgets.some((w) => w.type === 'camera')) widgets.push({ type: 'camera' });
            widgets.push({ type: 'video_click', command: { kind: 'point' } });
        }
        let profile;
        try { profile = validateProfile({ ...base, id, version: 1, name: `${robot.name} controls`, commands, widgets }); }
        catch (e) { if (e.code === 'bot.profile_invalid') fail(422, 'bot.profile_invalid', e.detail || e.message); throw e; }
        await db.tx(async (t) => {
            await t.query(`INSERT INTO robot_profiles (id, version, profile, created_at, robot_id, source_profile_id)
                VALUES ($1, 1, $2::jsonb, $3, $4, $5)
                ON CONFLICT (id, version) DO UPDATE SET profile = EXCLUDED.profile`,
            [id, JSON.stringify(profile), iso(now()), robotId, sourceId]);
            await t.query('UPDATE robots SET profile_id = $2, profile_version = 1, updated_at = $3 WHERE id = $1', [robotId, id, iso(now())]);
        });
        await auditCommand({ robotId, subject: actor.subject, operatorKind: actor.kind, role: 'owner', kind: 'profile.local',
            value: { buttons: Object.keys(buttons || {}), point: !!point }, result: 'ack' });
        if (link && link.refreshConfig) await link.refreshConfig(robotId);
        if (link && link.broadcast) link.broadcast(robotId);
        return profile;
    }
    async function useCatalogueProfile(robotId, actor) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!actor || actor.subject !== robot.owner_subject) fail(403, 'bot.forbidden', 'only the owner may change the profile');
        const local = await localProfile(robotId);
        if (!local || robot.profile_id !== `local.${robotId.toLowerCase()}`) fail(422, 'bot.invalid_profile', 'this robot is using its catalogue profile');
        const source = await getProfile(db, local.source_profile_id);
        if (!source) fail(422, 'bot.unknown_profile', 'catalogue profile is missing');
        await db.query('UPDATE robots SET profile_id = $2, profile_version = $3, updated_at = $4 WHERE id = $1', [robotId, source.id, source.version, iso(now())]);
        await auditCommand({ robotId, subject: actor.subject, operatorKind: actor.kind, role: 'owner', kind: 'profile.catalogue',
            value: { profile_id: source.id }, result: 'ack' });
        if (link && link.refreshConfig) await link.refreshConfig(robotId);
        if (link && link.broadcast) link.broadcast(robotId);
        return source.profile;
    }
    /** Opt a robot in or out of anonymous read-only embedding (the owner check is the caller's; no event). */
    async function setEmbedPublic(id, value) {
        // Unlisting is part of stopping public watching: a listed robot is always watchable.
        await db.query(`UPDATE robots SET embed_public = $2, updated_at = $3${value ? '' : ', listed = false, listed_at = NULL'} WHERE id = $1`, [id, !!value, iso(now())]);
        return getRobot(id);
    }
    /**
     * List a robot in the public directory (/robots, its page /r/:id) or take it out. Listing makes it watchable by
     * anyone (embed_public), since a directory entry nobody can watch is no entry; unlisting leaves embedding as it was.
     * The owner check is the caller's.
     */
    /** Let the owner's OpenVibe.Actor agent drive the robot as the owner, or stop it (the owner check is the caller's). */
    async function setAgentControl(id, value) {
        await db.query('UPDATE robots SET agent_control = $2, updated_at = $3 WHERE id = $1', [id, !!value, iso(now())]);
        return getRobot(id);
    }
    async function setListed(id, value) {
        if (value) await db.query('UPDATE robots SET listed = true, listed_at = COALESCE(listed_at, $2), embed_public = true, updated_at = $2 WHERE id = $1', [id, iso(now())]);
        else await db.query('UPDATE robots SET listed = false, listed_at = NULL, updated_at = $2 WHERE id = $1', [id, iso(now())]);
        return getRobot(id);
    }
    /** The listed robots, newest listing first (the directory). */
    async function listListed({ limit = 60 } = {}) {
        return db.many('SELECT * FROM robots WHERE listed ORDER BY listed_at DESC, id LIMIT $1', [Math.max(1, Math.min(200, limit))]);
    }
    /**
     * Remove a robot. Its OpenRestream stream's key is revoked first (rotated with no grace, its sessions ended), so
     * nothing publishes as the robot afterwards; an OpenRestream that refuses or does not answer leaves the robot in
     * place for the owner to retry. The stream is archived when nothing was live (OpenRestream refuses a live one).
     */
    async function removeRobot(id) {
        const robot = await getRobot(id);
        if (robot && robot.openre_stream_id && !openre) log.warn(`[Bot] robot ${id} removed with OpenRe.Stream stream ${robot.openre_stream_id} left as it is: OpenRe.Stream is not configured`);
        if (robot && robot.openre_stream_id && openre) {
            const ended = await openre.rotate(robot.openre_stream_id, robot.owner_subject, { grace_seconds: 0, end_sessions: true });
            if (ended && !ended.sessions_ending) {
                await openre.archive(robot.openre_stream_id, robot.owner_subject)
                    .catch((e) => log.warn(`[Bot] OpenRe.Stream stream ${robot.openre_stream_id} of removed robot ${id} not archived: ${e.message}`));
            }
        }
        await db.query('DELETE FROM robots WHERE id = $1', [id]);
    }

    // ── Pairing (ADR-043 decision 2) ──────────────────────────────────────────────────────────────
    // What runs once a robot's device has paired (its stream exists from then on): a device claim's choices
    // (server/claims.js). A hook that fails is logged; the pairing stands.
    const pairedHooks = [];
    const onPaired = (fn) => { pairedHooks.push(fn); };
    async function paired(robotId) {
        for (const fn of pairedHooks) {
            try { await fn(robotId); } catch (e) { log.warn(`[Bot] after pairing ${robotId}: ${e.message}`); }
        }
    }
    const networkPairing = () => config.pairing.authority === 'network';
    async function createPairingCode(robotId, createdBy, installerUrl, robotRow = null) {
        const robot = robotRow || await getRobot(robotId);
        const local = robot && robot.profile_id.startsWith('local.') ? await localProfile(robotId) : null;
        const driver = driverForProfile(local ? local.source_profile_id : robot && robot.profile_id);
        if (networkPairing()) return mintOnNetwork(robotId, robot.owner_subject, installerUrl, driver);
        const code = newCode();
        const at = iso(now());
        const expires = iso(now() + config.pairing.ttlMs);
        // One live code per robot: an older unused one is replaced.
        await db.tx(async (t) => {
            await t.query('DELETE FROM pairing_codes WHERE robot_id = $1 AND used_at IS NULL', [robotId]);
            await t.query('INSERT INTO pairing_codes (id, robot_id, code_hash, created_by, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
                [prefixedId('pair', now()), robotId, hashSecret(code), createdBy || null, expires, at]);
        });
        return { code: formatCode(code), expires_at: expires, installer: installerCommand(robotId, formatCode(code), installerUrl, driver) };
    }
    /** ` --driver <kind>` for a profile that needs a real driver; nothing for `none` (the installer's default). */
    const driverFlag = (driver) => (driver && driver !== 'none' ? ` --driver ${driver}` : '');
    function installerCommand(robotId, code, installerUrl, driver = 'none') {
        const url = installerUrl || config.installer.scriptUrl;
        return `curl -fsSL ${url} | sh -s -- --robot ${robotId} --code ${code}${driverFlag(driver)}`;
    }
    /**
     * BOT_PAIRING_AUTHORITY=network (plan T15 B2): Network mints the code for the robot's owner (POST
     * /internal/link-pairings, ref = the robot) and Bot stores none. The machine redeems it on Network and
     * reaches Bot with a node token (bindNode). A Network that does not answer is 503 bot.network_unavailable.
     */
    async function mintOnNetwork(robotId, ownerSubject, installerUrl, driver = 'none') {
        if (!nodes) fail(503, 'bot.network_unavailable', 'Network pairing is not configured here');
        const p = await nodes.pair({ subject: ownerSubject, ref: robotId });
        if (!p || typeof p.pairing_id !== 'string' || typeof p.code !== 'string') fail(503, 'bot.network_unavailable', 'Network answered no pairing code');
        const url = installerUrl || config.installer.scriptUrl;
        return {
            code: p.code, expires_at: p.expires_at, pairing_id: p.pairing_id,
            installer: `curl -fsSL ${url} | sh -s -- --network ${config.network.url} --pairing ${p.pairing_id} --code ${p.code}${driverFlag(driver)}`,
        };
    }
    /**
     * Redeem a pairing code. `robot` (from the installer command/QR) attributes a wrong code to that
     * robot's live code and counts the try (5 end it); without it the code is matched by hash across
     * every live code. On success the credential and the publish key are returned once, never stored in
     * the clear. The publish key is a new ingest key of the robot's OpenRestream stream (newStreamKey), asked for
     * only once the code is good: an OpenRestream that refuses or does not answer fails the pairing and leaves the
     * code unused, with no device. Without OpenRestream configured the device pairs without video.
     */
    async function redeem({ robot = null, code, agent_version = null, device_kind = 'onboard', drivers = [], capabilities = {}, name = null }) {
        if (networkPairing()) fail(410, 'bot.pairing_moved', `pairing moved to OpenVibe.Network: pair this machine on ${config.network.url}`);
        const normal = normaliseCode(code);
        if (!isCodeShape(normal)) fail(422, 'bot.invalid_pairing_code', 'the pairing code must be 8 characters (XXXX-XXXX)');
        const hash = hashSecret(normal);
        const at = iso(now());
        // A wrong try must survive the refusal, so refusals are returned (not thrown) inside the
        // transaction and raised only after it commits.
        const result = await db.tx(async (t) => {
            let row = null;
            if (robot) {
                row = await t.maybe('SELECT * FROM pairing_codes WHERE robot_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE', [robot]);
                if (!row) return { error: [404, 'bot.no_pairing_code', 'this robot has no pairing code; ask the owner for a new one'] };
                if (!secretEquals(row.code_hash, hash)) {
                    const tries = row.tries + 1;
                    const dead = tries >= config.pairing.maxTries;
                    await t.query('UPDATE pairing_codes SET tries = $2, used_at = CASE WHEN $3 THEN $4 ELSE used_at END WHERE id = $1', [row.id, tries, dead, at]);
                    return { error: [403, dead ? 'bot.pairing_code_locked' : 'bot.pairing_code_invalid', dead ? 'too many wrong tries; the code is dead' : 'that is not the pairing code'] };
                }
            } else {
                row = await t.maybe('SELECT * FROM pairing_codes WHERE code_hash = $1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE', [hash]);
                if (!row) return { error: [403, 'bot.pairing_code_invalid', 'that is not a live pairing code'] };
            }
            if (row.used_at) return { error: [403, 'bot.pairing_code_used', 'that pairing code has already been used'] };
            if (new Date(row.expires_at).getTime() <= now()) return { error: [403, 'bot.pairing_code_expired', 'that pairing code has expired'] };
            if (row.tries >= config.pairing.maxTries) return { error: [403, 'bot.pairing_code_locked', 'too many wrong tries; the code is dead'] };
            const deviceDisplayName = text(name, 'name', 80);
            const issued = await newStreamKey(await t.maybe('SELECT * FROM robots WHERE id = $1', [row.robot_id]));
            await t.query('UPDATE pairing_codes SET used_at = $2 WHERE id = $1', [row.id, at]);
            const deviceId = prefixedId('dev', now());
            const credential = token(32);
            if (issued) await keepStream(t, row.robot_id, issued.streamId, deviceId);
            const device = await t.maybe(
                `INSERT INTO devices (id, robot_ids, name, kind, agent_version, drivers, capabilities, credential_hash, publish_key_hint, created_at, updated_at)
                 VALUES ($1, $2::jsonb, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $10) RETURNING *`,
                [deviceId, JSON.stringify([row.robot_id]), deviceDisplayName, device_kind, storable(agent_version || ''), JSON.stringify(drivers || []), JSON.stringify(capabilities || {}), hashSecret(credential), issued ? issued.hint : null, at]);
            return { device, credential, issued, robot_id: row.robot_id };
        });
        if (result.error) fail(result.error[0], result.error[1], result.error[2]);
        await paired(result.robot_id);
        const profile = await getProfile(db, (await getRobot(result.robot_id)).profile_id);
        return { device: result.device, credential: result.credential, ...videoKey(result.issued), profile: profile ? profile.profile : null };
    }
    // ── Video: the robot's OpenRestream stream (T15 R5) ─────────────────────────────────────────────────
    // OpenRestream's WHIP worker admits only its own ingest keys, so the publish key is always one OpenRestream issued for
    // the robot's stream (external ref bot:robot:<id>); Bot keeps the stream id and the key's hint, never the
    // key. One stream per robot, so the device given the newest key is the robot's publisher.
    /**
     * A new ingest key for the robot's OpenRestream stream → { streamId, key, hint }, or null when OpenRestream is not
     * configured. The stored stream is rotated (graceSeconds: how long the previous key keeps publishing);
     * with none stored, or one OpenRestream no longer has, the stream is found by its external ref and rotated, or
     * else created with its first key. Throws OpenRestream's refusal or silence (502/503) and writes nothing here.
     */
    async function newStreamKey(robot, graceSeconds = 0) {
        if (!openre || !robot) return null;
        const owner = robot.owner_subject;
        const rotated = async (streamId) => {
            const r = await openre.rotate(streamId, owner, { grace_seconds: graceSeconds, end_sessions: false });
            return r && { streamId, key: r.key };
        };
        let out = robot.openre_stream_id ? await rotated(robot.openre_stream_id) : null;
        if (!out) {
            const found = await openre.find(`bot:robot:${robot.id}`, owner);
            if (found && found.id) out = await rotated(found.id);
        }
        if (!out) {
            const created = await openre.create({
                // Its recordings are public like the Live channel it shows on (12-01: unlisted robot recordings showed nowhere).
                title: robot.name, protocols: ['webrtc'], recording_mode: 'none', recording_visibility: 'public', playback_visibility: 'unlisted',
                external_refs: [{ service: 'bot', type: 'robot', id: robot.id, label: robot.name }],
            }, owner);
            out = created && created.stream && { streamId: created.stream.id, key: created.key };
        }
        if (!out || typeof out.streamId !== 'string' || !out.key || typeof out.key.key !== 'string' || !out.key.key) {
            fail(503, 'bot.openre_unavailable', 'OpenRe.Stream answered no ingest key for the robot');
        }
        return { streamId: out.streamId, key: out.key.key, hint: typeof out.key.hint === 'string' ? out.key.hint.slice(0, 16) : null };
    }
    /** Record the robot's stream and that `deviceId` now holds its key: other devices' keys are retired. */
    async function keepStream(t, robotId, streamId, deviceId) {
        await t.query('UPDATE robots SET openre_stream_id = $2 WHERE id = $1 AND openre_stream_id IS DISTINCT FROM $2', [robotId, streamId]);
        await t.query('UPDATE devices SET publish_key_hint = NULL WHERE robot_ids @> $1::jsonb AND id <> $2 AND publish_key_hint IS NOT NULL',
            [JSON.stringify([robotId]), deviceId]);
    }
    /** The answer fields for an issued key: publish_key and whip_url, or video: 'not_configured' without OpenRestream. */
    function videoKey(issued) {
        if (!issued) return { video: 'not_configured' };
        const whUrl = whipUrl(issued.key);
        return { publish_key: issued.key, ...(whUrl ? { whip_url: whUrl } : {}) };
    }
    /**
     * Where the device publishes its camera: OpenRestream's WHIP ingest (`POST <base>/<key>`, RFC 9725) with
     * this device's publish key as the stream key. The key must be one OpenRestream admits, an ingest key OpenRestream
     * issued for the robot's stream (newStreamKey): OpenRestream refuses any other. It carries the key, so it is
     * shown once, with the key.
     * The base's trailing slashes are trimmed; with no base (BOT_WHIP_BASE unset or empty) it is null, and
     * the caller omits the field entirely rather than sending null or an empty string.
     */
    function whipUrl(publishKey) {
        const base = config.media && config.media.whipBase;
        const clean = base ? String(base).replace(/\/+$/, '') : '';
        return clean && publishKey ? `${clean}/${encodeURIComponent(publishKey)}` : null;
    }
    // ── Streaming toggles (the owner's OpenRestream stream is the single source of truth) ────────────────
    // Bot stores no copy: `media` is the stream's recording_mode ('vod' on, 'none' off) and `live` its
    // mirror_to_live. `live` is the owner's consent, but OpenRestream mirrors a session into their Live channel
    // only once Live plays OpenRestream streams for that channel, so the answer always carries `effective`.
    const LIVE_EFFECTIVE = 'when your Live channel plays OpenRe.Stream streams';
    const streamingState = (robot, stream) => ({
        available: true,
        media: { on: stream.recording_mode === 'vod' },
        live: { on: !!stream.mirror_to_live, effective: LIVE_EFFECTIVE },
        stream_id: robot.openre_stream_id,
    });
    /** The offline shape: nothing to read, with why — OpenRestream unset, no stream yet, or OpenRestream lost it. */
    const streamingUnavailable = (robot, reason) => ({
        available: false, reason, stream_id: robot.openre_stream_id || null,
        media: { on: false }, live: { on: false, effective: LIVE_EFFECTIVE },
    });
    /**
     * The robot's streaming toggles, read from its OpenRestream stream. `available: false` with reason
     * 'not_configured' (OpenRestream unset), 'not_paired' (the robot has no stream yet) or 'stream_missing'
     * (OpenRestream answers 404).
     */
    async function streaming(robotId) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!openre) return streamingUnavailable(robot, 'not_configured');
        if (!robot.openre_stream_id) return streamingUnavailable(robot, 'not_paired');
        const stream = await openre.get(robot.openre_stream_id, robot.owner_subject);
        if (!stream) return streamingUnavailable(robot, 'stream_missing');
        return streamingState(robot, stream);
    }
    /**
     * Turn `media` (recording_mode 'vod'/'none') or `live` (mirror_to_live) on or off on the robot's OpenRestream
     * stream, and audit the change once (kind streaming.media/streaming.live, value { on }). Idempotent:
     * setting the value it already has answers the state and writes no audit row.
     */
    async function setStreaming(robotId, actor, { to, on } = {}) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        if (!['media', 'live'].includes(to) || typeof on !== 'boolean') fail(422, 'bot.invalid_streaming', "to must be 'media' or 'live' and on must be true or false");
        if (!openre) fail(409, 'bot.openre_not_configured', 'OpenRe.Stream is not configured here');
        if (!robot.openre_stream_id) fail(409, 'bot.not_paired', 'the robot has no OpenRe.Stream stream yet; pair a device first');
        const current = await openre.get(robot.openre_stream_id, robot.owner_subject);
        if (!current) fail(409, 'bot.not_paired', 'OpenRe.Stream no longer has the robot\'s stream; pair a device again');
        const already = to === 'media' ? current.recording_mode === 'vod' : !!current.mirror_to_live;
        if (already === on) return streamingState(robot, current);
        let updated;
        if (to === 'live' && on) {
            // OpenRestream links a slot on the owner's Live channel first and leaves mirror_to_live off when Live refuses
            // (no Live account, every slot taken): that refusal is said, not dropped (2026-11-30: the owner's switch
            // stayed off with no word while their three Live slots were full).
            const shown = await openre.showOnLive(robot.openre_stream_id, robot.owner_subject);
            if (!shown) fail(409, 'bot.not_paired', 'OpenRe.Stream no longer has the robot\'s stream; pair a device again');
            if (shown.live && shown.live.linked === false) {
                fail(409, 'bot.live_refused', String(shown.live.reason || 'OpenVibe Live did not take the stream').slice(0, 300));
            }
            updated = shown.stream;
        } else {
            // Recording on: public, like the Live channel the robot shows on (a stream made before 12-01 said unlisted).
            const fields = to === 'media' ? { recording_mode: on ? 'vod' : 'none', ...(on ? { recording_visibility: 'public' } : {}) } : { mirror_to_live: on };
            updated = await openre.update(robot.openre_stream_id, fields, robot.owner_subject);
        }
        if (!updated) fail(409, 'bot.not_paired', 'OpenRe.Stream no longer has the robot\'s stream; pair a device again');
        await auditCommand({
            robotId, subject: actor && actor.subject, operatorKind: actor && actor.kind, role: 'owner',
            kind: `streaming.${to}`, value: { on }, result: 'ack',
        });
        return streamingState(robot, updated);
    }
    // ── Panel video: the robot's live OpenRestream WebRTC session (T15) ──────────────────────────────────
    /**
     * The viewer signaling URL of the robot's open WebRTC session, or null. The session list names the
     * stream's open session — only ever through the robot owner's OpenRestream view — and a WebRTC session's
     * playback descriptor carries `webrtc.signaling_url`, keyed by the session's playback id, never the
     * ingest key (OpenRestream README "playback descriptor"). Null without OpenRestream, without a stream, with
     * nothing publishing, or when the live session is not WebRTC: the panel's tile keeps its
     * placeholder. OpenRestream refusing or not answering throws like any client call; the caller decides.
     */
    async function liveVideo(robotId) {
        if (!openre) return null;
        const robot = await getRobot(robotId);
        if (!robot || !robot.openre_stream_id) return null;
        const open = await openre.sessions(robot.openre_stream_id, robot.owner_subject, { state: 'open' });
        const session = open.find((s) => s && s.protocol === 'webrtc') || null;
        if (!session) return null;
        const descriptor = await openre.playback(session.id, robot.owner_subject);
        const url = descriptor && descriptor.webrtc && descriptor.webrtc.signaling_url;
        return typeof url === 'string' && /^wss?:\/\//.test(url) ? url : null;
    }
    async function prunePairingCodes() {
        await db.query('DELETE FROM pairing_codes WHERE expires_at < $1', [iso(now() - 24 * 3600 * 1000)]);
    }

    // ── Devices (ADR-043 decision 1) ──────────────────────────────────────────────────────────────
    function byCredential(credential) {
        if (!credential) return Promise.resolve(null);
        const hash = hashSecret(credential);
        return db.maybe(
            `SELECT * FROM devices WHERE revoked_at IS NULL AND (credential_hash = $1 OR (credential_prev_hash = $1 AND prev_valid_until > $2))`,
            [hash, iso(now())]);
    }
    async function getDevice(id) { return db.maybe('SELECT * FROM devices WHERE id = $1', [id]); }
    /**
     * The device row for a server-side connector (server/onvif): a real kind 'server' row, so the owner sees
     * the camera as a device of the robot, keyed by a deterministic id so a restart reuses it instead of
     * adding one per boot. It holds no credential: the connector attaches in-process, never over /device, so
     * the stored hash is of a random token nothing is ever given (and a revoked row is left alone).
     */
    async function ensureServerDevice({ id, robotId, name, drivers = [], capabilities = {} }) {
        const inserted = await db.maybe(
            `INSERT INTO devices (id, robot_ids, name, kind, agent_version, drivers, capabilities, credential_hash, created_at, updated_at)
             VALUES ($1, $2::jsonb, $3, 'server', NULL, $4::jsonb, $5::jsonb, $6, $7, $7)
             ON CONFLICT (id) DO UPDATE SET robot_ids = EXCLUDED.robot_ids, name = EXCLUDED.name,
                 drivers = EXCLUDED.drivers, capabilities = EXCLUDED.capabilities, updated_at = EXCLUDED.updated_at
             WHERE devices.revoked_at IS NULL RETURNING *`,
            [id, JSON.stringify([robotId]), name, JSON.stringify(drivers), JSON.stringify(capabilities), hashSecret(token(32)), iso(now())]);
        return inserted || db.maybe('SELECT * FROM devices WHERE id = $1 AND revoked_at IS NULL', [id]);
    }
    async function listDevicesForRobot(robotId) {
        return db.many('SELECT * FROM devices WHERE robot_ids @> $1::jsonb ORDER BY created_at DESC', [JSON.stringify([robotId])]);
    }
    /**
     * A new credential and a new publish key (the robot's OpenRestream stream rotated; the old key keeps publishing
     * for the credential's grace). OpenRestream is asked first: if it refuses or does not answer, nothing changes.
     */
    async function rotateDevice(id) {
        const d = await getDevice(id);
        if (!d || d.revoked_at) fail(404, 'bot.device_not_found', 'no live device');
        const robotId = json(d.robot_ids, [])[0];
        const issued = await newStreamKey(await getRobot(robotId), Math.ceil(config.device.rotateGraceMs / 1000));
        const credential = token(32);
        const at = iso(now());
        const updated = await db.tx(async (t) => {
            if (issued) await keepStream(t, robotId, issued.streamId, id);
            return t.maybe(
                `UPDATE devices SET credential_hash = $2, credential_prev_hash = $3, prev_valid_until = $4,
                    publish_key_hint = CASE WHEN $5 THEN $6 ELSE publish_key_hint END, updated_at = $7
                 WHERE id = $1 RETURNING *`,
                [id, hashSecret(credential), d.credential_hash, iso(now() + config.device.rotateGraceMs), !!issued, issued ? issued.hint : null, at]);
        });
        return { device: updated, credential, ...videoKey(issued) };
    }
    /**
     * Revoke the OpenRestream key a device holds, after the device itself is revoked: the robot's stream is rotated
     * with no grace and its sessions ended (OpenRestream refuses to archive a live stream). The new key is shown to
     * no one; the robot's next pairing or rotation issues another. A failure throws and keeps the device's
     * key hint, so the owner's retry asks again. → true when a key was revoked.
     */
    async function revokeVideo(id) {
        const d = await getDevice(id);
        if (!d || !d.publish_key_hint) return false;
        const robot = await getRobot(json(d.robot_ids, [])[0]);
        if (robot && robot.openre_stream_id) {
            if (!openre) {
                log.warn(`[Bot] device ${id} revoked but its key on OpenRe.Stream stream ${robot.openre_stream_id} was not: OpenRe.Stream is not configured`);
                return false;
            }
            await openre.rotate(robot.openre_stream_id, robot.owner_subject, { grace_seconds: 0, end_sessions: true });
        }
        await db.query('UPDATE devices SET publish_key_hint = NULL WHERE id = $1', [id]);
        return true;
    }
    async function revokeDevice(id) {
        const d = await getDevice(id);
        if (!d) fail(404, 'bot.device_not_found', 'no such device');
        const at = iso(now());
        const updated = await db.maybe('UPDATE devices SET revoked_at = $2, credential_prev_hash = NULL, prev_valid_until = NULL, updated_at = $2 WHERE id = $1 RETURNING *', [id, at]);
        changed();
        return updated;
    }

    /**
     * Network revoked a node principal (network.link.revoked: its owner, the pairing service or an account deletion):
     * every live device bound to it is revoked here too, without asking Network again. → the revoked rows
     */
    async function revokeByNode(principalId) {
        const at = iso(now());
        const rows = await db.many('UPDATE devices SET revoked_at = $2, credential_prev_hash = NULL, prev_valid_until = NULL, updated_at = $2 WHERE node_principal = $1 AND revoked_at IS NULL RETURNING *', [String(principalId), at]);
        if (rows.length) changed();
        return rows;
    }

    // ── Network-paired devices (node principals, T2 §9.2 B1) ──────────────────────────────────────
    /**
     * The live device bound to Network node principal `principalId`, creating it on first use. Idempotent:
     * a live row is returned as it is. Otherwise Network's record decides (GET /internal/link-principals/:id
     * with Bot's service token): the principal must be active, paired for Bot, for a robot of the principal's
     * own owner; anything else is 403 bot.link_not_bound. A principal whose device the owner revoked here
     * never binds again. The row starts from Network's record and safe values only; what the device declares
     * arrives later in its `status` frames.
     */
    async function bindNode(principalId) {
        const known = await db.maybe(
            'SELECT * FROM devices WHERE node_principal = $1 ORDER BY (revoked_at IS NULL) DESC, created_at DESC LIMIT 1', [principalId]);
        if (known && !known.revoked_at) return known;
        const refuse = (why) => fail(403, 'bot.link_not_bound', why);
        if (known) refuse('this machine was revoked on Bot; pair it again');
        if (!nodes) refuse('Network-paired machines are not configured here');
        const p = await nodes.get(principalId);
        if (!p || p.principal !== principalId) refuse('Network knows no such machine paired for Bot');
        if (p.status !== 'active') refuse(`the machine is ${p.status} on Network`);
        if (!p.paired_for || p.paired_for.service !== 'bot') refuse('the machine was not paired for Bot');
        // A worker machine (plan T14/T16) runs its owner's own jobs and serves no robot: its pairing names the owner
        // (ref `worker:<owner>`), and the device keeps that owner.
        const worker = !!(p.owner && p.owner.kind === 'user' && USER_SUBJECT.test(String(p.owner.subject)) && p.paired_for.ref === workerRef(p.owner.subject));
        // A phone pairs for its person, not for a robot: it is a device of kind 'phone' with no robot and no video.
        const phone = !!(p.owner && p.owner.kind === 'user' && USER_SUBJECT.test(String(p.owner.subject)) && p.paired_for.ref === phoneRef(p.owner.subject));
        // A rented machine (plan S12): paired by Run for its compute owner (BOT_RENTAL_OWNER) and nobody else, named by its rental
        // id from the ref (never from what the machine says), so Run's broker can bind the rental to it.
        const rentalId = typeof p.paired_for.ref === 'string' && p.paired_for.ref.startsWith('rental:') ? p.paired_for.ref.slice(7) : null;
        const rental = !!(rentalId && RENTAL_ID.test(rentalId) && config.rentals && config.rentals.owner && p.owner && p.owner.kind === 'user'
            && p.owner.subject === config.rentals.owner);
        if (rentalId && !rental) refuse('a rental machine joins only for the configured compute owner');
        const robot = !worker && !phone && !rental && isRobotId(p.paired_for.ref) ? await getRobot(p.paired_for.ref) : null;
        if (!worker && !phone && !rental && (!robot || !p.owner || p.owner.kind !== 'user' || p.owner.subject !== robot.owner_subject)) refuse("the machine was not paired for one of its owner's robots");
        const at = iso(now());
        const name = typeof p.name === 'string' ? storable(p.name).trim().slice(0, 80) || null : null;
        // Two first connections at once: the unique index lets one insert win, and the other reads it.
        const inserted = await db.maybe(
            `INSERT INTO devices (id, robot_ids, name, kind, agent_version, drivers, capabilities, credential_hash, node_principal, owner_subject, created_at, updated_at)
             VALUES ($1, $2::jsonb, $3, $4, NULL, '[]'::jsonb, '{}'::jsonb, NULL, $5, $6, $7, $7)
             ON CONFLICT (node_principal) WHERE node_principal IS NOT NULL AND revoked_at IS NULL DO NOTHING RETURNING *`,
            [prefixedId('dev', now()), JSON.stringify(worker || phone || rental ? [] : [robot.id]), rental ? rentalId : name, worker || rental ? 'server' : phone ? 'phone' : 'onboard', principalId,
                worker || phone || rental ? p.owner.subject : null, at]);
        // A rental is OpenVibe's own desk host for other people from its first minute: agents may use it, it lends browser
        // desks, it is official (first-party trust) and it hosts desks (Run places pool sessions there).
        if (inserted && rental) {
            // It stands in a data centre: everyone's jobs may use its internet connection (server/machine-network.js).
            await db.maybe(`UPDATE devices SET agent_computer = true, shared_desks = true, official = true, official_at = $2, official_by = 'svc:run',
                roles = '["desks.host"]'::jsonb, network_for = 'everyone', updated_at = $2 WHERE id = $1`, [inserted.id, at]);
        }
        changed();
        return (rental && inserted ? await db.maybe('SELECT * FROM devices WHERE id = $1', [inserted.id]) : inserted)
            || db.maybe('SELECT * FROM devices WHERE node_principal = $1 AND revoked_at IS NULL', [principalId]);
    }

    // ── Machines that run their owner's jobs (plan T14/T16) ────────────────────────────────────────
    /**
     * A one-time code for `ownerSubject` to add a machine that runs their own jobs (Network pairing, ref
     * `worker:<owner>`; Network keeps one live code per ref, so a new code replaces an unused one). The installer
     * command turns the Link's job worker on (`--worker`). → { code, expires_at, pairing_id, installer }
     */
    async function mintMachine(ownerSubject, installerUrl) {
        if (!nodes) fail(503, 'bot.network_unavailable', 'Network pairing is not configured here');
        const p = await nodes.pair({ subject: ownerSubject, ref: workerRef(ownerSubject) });
        if (!p || typeof p.pairing_id !== 'string' || typeof p.code !== 'string') fail(503, 'bot.network_unavailable', 'Network answered no pairing code');
        const url = installerUrl || config.installer.scriptUrl;
        return {
            code: p.code, expires_at: p.expires_at, pairing_id: p.pairing_id,
            installer: `curl -fsSL ${url} | sh -s -- --network ${config.network.url} --pairing ${p.pairing_id} --code ${p.code} --worker`,
        };
    }
    /**
     * A one-time code for a rented machine of `ownerSubject` (Run's compute owner) to join as rental `rentalId` (plan S12): Network
     * pairing ref `rental:<id>`, one live code per rental. Run passes it to the provider as the machine's environment; the
     * image pairs with it at boot. → { code, expires_at, pairing_id, network_url }
     */
    async function mintRental(ownerSubject, rentalId) {
        if (!nodes) fail(503, 'bot.network_unavailable', 'Network pairing is not configured here');
        if (!config.rentals || !config.rentals.owner || ownerSubject !== config.rentals.owner) fail(403, 'bot.forbidden', 'rentals join only for the configured compute owner');
        if (!RENTAL_ID.test(String(rentalId || ''))) fail(422, 'bot.invalid_input', 'rental_id is Run\'s rental id (ov-<uuid>)');
        const p = await nodes.pair({ subject: ownerSubject, ref: rentalRef(rentalId) });
        if (!p || typeof p.pairing_id !== 'string' || typeof p.code !== 'string') fail(503, 'bot.network_unavailable', 'Network answered no pairing code');
        return { code: p.code, expires_at: p.expires_at, pairing_id: p.pairing_id, network_url: config.network.url };
    }
    /** The person's live machines that run jobs: their worker machines, and their robots' machines that have a job worker. */
    async function listMachines(subject) {
        return db.many(
            `SELECT d.* FROM devices d
             WHERE d.revoked_at IS NULL AND d.kind <> 'phone' AND (d.owner_subject = $1 OR (d.capabilities -> 'worker' IS NOT NULL AND EXISTS (
                 SELECT 1 FROM robots r WHERE r.owner_subject = $1 AND d.robot_ids @> jsonb_build_array(r.id))))
             ORDER BY d.created_at DESC`, [subject]);
    }
    // ── Link on the phone (plan 2026-11-07 §13.2) ──────────────────────────────────────────────────
    /**
     * A one-time code for the person's phone (OpenVibe Link for Android). Network pairs it with ref `phone:<owner>`;
     * the app redeems the code there and binds on Bot with a node token, and the device it makes is kind 'phone',
     * with that owner and no robot. Network keeps one live code per ref, so a new one replaces an unused one.
     * → { code, expires_at, pairing_id, qr }: `qr` is what openvibe.bot/link/phone draws, and what the app's scanner reads.
     */
    async function mintPhone(ownerSubject) {
        if (!nodes) fail(503, 'bot.network_unavailable', 'Network pairing is not configured here');
        const p = await nodes.pair({ subject: ownerSubject, ref: phoneRef(ownerSubject) });
        if (!p || typeof p.pairing_id !== 'string' || typeof p.code !== 'string') fail(503, 'bot.network_unavailable', 'Network answered no pairing code');
        return {
            code: p.code, expires_at: p.expires_at, pairing_id: p.pairing_id,
            // No network=: the app talks only to its own build's server, and a link naming another is refused.
            qr: `openvibe-link://pair?code=${encodeURIComponent(p.code)}&pairing=${encodeURIComponent(p.pairing_id)}`,
        };
    }
    // ── The live screen (plan T14, contracts 0.182.0) ──────────────────────────────────────────────────────
    /**
     * A new ingest key for the machine's own screen stream on OpenRestream, as its owner → { streamId, key, whipUrl }.
     * One private stream per machine (external ref bot:machine:<id>): playback private, no recording, never on Live.
     * Each start rotates the key and ends a session still open, so only the newest start publishes. Bot keeps the
     * stream id, never the key, which goes once to the machine in its start command. Throws 503 without OpenRestream
     * or a WHIP ingest.
     */
    async function screenKey(device, owner) {
        if (!openre || !whipUrl('x')) fail(503, 'bot.openre_unavailable', 'OpenRe.Stream is not configured here, so the screen cannot be shown');
        const rotated = async (streamId) => {
            const r = await openre.rotate(streamId, owner, { grace_seconds: 0, end_sessions: true });
            return r && { streamId, key: r.key };
        };
        let out = device.screen_stream_id ? await rotated(device.screen_stream_id) : null;
        if (!out) {
            const found = await openre.find(`bot:machine:${device.id}`, owner);
            if (found && found.id) out = await rotated(found.id);
        }
        if (!out) {
            const label = String(device.name || device.id).slice(0, 100);
            const created = await openre.create({
                title: `${label} screen`, protocols: ['webrtc'], recording_mode: 'none', recording_visibility: 'private',
                playback_visibility: 'private', mirror_to_live: false,
                external_refs: [{ service: 'bot', type: 'machine', id: device.id, label }],
            }, owner);
            out = created && created.stream && { streamId: created.stream.id, key: created.key };
        }
        if (!out || typeof out.streamId !== 'string' || !out.key || typeof out.key.key !== 'string' || !out.key.key) {
            fail(503, 'bot.openre_unavailable', 'OpenRe.Stream answered no ingest key for the screen');
        }
        if (out.streamId !== device.screen_stream_id) {
            await db.query('UPDATE devices SET screen_stream_id = $2, updated_at = $3 WHERE id = $1', [device.id, out.streamId, iso(now())]);
        }
        return { streamId: out.streamId, key: out.key.key, whipUrl: whipUrl(out.key.key) };
    }
    /**
     * A desk shown on the owner's OpenVibe Live channel, at their request (the Desks plan's D8) → { streamId, key, whipUrl,
     * live: { linked, channel_url?, code?, reason? } }. A second stream of the machine's (external ref
     * bot:machine_live:<id>), public, never the private screen stream: switching its mirror_to_live on has OpenRestream
     * link it to a slot on their channel (once; Live then shows each session at openvibe.live/@them). Each start rotates
     * the key. Throws 503 without OpenRestream or a WHIP ingest.
     */
    async function liveScreenKey(device, owner) {
        if (!openre || !whipUrl('x')) fail(503, 'bot.openre_unavailable', 'OpenRe.Stream is not configured here, so a desk cannot go live');
        const found = await openre.find(`bot:machine_live:${device.id}`, owner);
        let out = null;
        if (found && found.id) {
            const r = await openre.rotate(found.id, owner, { grace_seconds: 0, end_sessions: true });
            out = r && { streamId: found.id, key: r.key };
        }
        if (!out) {
            const label = String(device.name || device.id).slice(0, 100);
            const created = await openre.create({
                title: `${label}: my agent at work`, protocols: ['webrtc'], recording_mode: 'none', recording_visibility: 'public',
                playback_visibility: 'public', mirror_to_live: false, show_on_live: false,
                external_refs: [{ service: 'bot', type: 'machine_live', id: device.id, label }],
            }, owner);
            out = created && created.stream && { streamId: created.stream.id, key: created.key };
        }
        if (!out || typeof out.streamId !== 'string' || !out.key || typeof out.key.key !== 'string' || !out.key.key) {
            fail(503, 'bot.openre_unavailable', 'OpenRe.Stream answered no ingest key for the desk');
        }
        const shown = await openre.showOnLive(out.streamId, owner);
        const slot = shown && shown.stream && (shown.stream.external_refs || []).find((r) => r && r.service === 'live' && r.type === 'managed_stream');
        const channel = (shown && shown.live && shown.live.channel_url) || (slot && slot.label) || null;
        const live = shown && shown.live && shown.live.linked === false
            ? { linked: false, code: shown.live.code || null, reason: shown.live.reason || null }
            : { linked: !!(shown && shown.stream && shown.stream.mirror_to_live && channel), channel_url: channel };
        return { streamId: out.streamId, key: out.key.key, whipUrl: whipUrl(out.key.key), live };
    }
    /** The viewer signaling URL of the machine's open screen session, as its owner, or null (none is live yet). */
    async function screenLive(device, owner) {
        if (!openre || !device.screen_stream_id) return null;
        const open = await openre.sessions(device.screen_stream_id, owner, { state: 'open' });
        const session = open.find((x) => x && x.protocol === 'webrtc') || null;
        if (!session) return null;
        const descriptor = await openre.playback(session.id, owner);
        const url = descriptor && descriptor.webrtc && descriptor.webrtc.signaling_url;
        return typeof url === 'string' && /^wss?:\/\//.test(url) ? url : null;
    }
    /** Stop: retire the screen stream's key and end its session at once → whether there was a stream. */
    async function screenEnd(device, owner) {
        if (!openre || !device.screen_stream_id) return false;
        await openre.rotate(device.screen_stream_id, owner, { grace_seconds: 0, end_sessions: true });
        return true;
    }
    /** A machine removed: its screen stream goes too (archived on OpenRestream). */
    async function screenArchive(device, owner) {
        if (!openre || !device.screen_stream_id) return false;
        await openre.archive(device.screen_stream_id, owner);
        await db.query('UPDATE devices SET screen_stream_id = NULL WHERE id = $1', [device.id]);
        return true;
    }
    /** Let the owner's watches probe from this machine, or stop them (the owner check is the caller's). */
    /** Vibe by voice on this machine, with its call word (the owner check is the caller's; null keeps the word). */
    async function setVoice(deviceId, on, callWord = null) {
        return db.maybe('UPDATE devices SET voice_on = $2, call_word = COALESCE($3, call_word), updated_at = $4 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!on, callWord, iso(now())]);
    }
    async function setWatchProbe(deviceId, value) {
        return db.maybe('UPDATE devices SET watch_probe = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /** Let the owner's AI run models on this machine (OpenVibe Link's ai plugin), or stop it (the owner check is the caller's). */
    async function setAiModels(deviceId, value) {
        return db.maybe('UPDATE devices SET ai_models = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /** Offer this machine's desks to other people, or stop (the owner check and the sandbox check are the caller's). */
    async function setSharedDesks(deviceId, value) {
        return db.maybe('UPDATE devices SET shared_desks = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /** Lend this machine's whole desktops to other people's agents, or stop (Link v0.65.0; the checks are the caller's). */
    async function setSharedDesktops(deviceId, value) {
        return db.maybe('UPDATE devices SET shared_desktops = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /** Run other people's jobs on this machine, or stop (Link v0.65.0 worker.serve_others; the checks are the caller's). */
    async function setSharedJobs(deviceId, value) {
        return db.maybe('UPDATE devices SET shared_jobs = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /**
     * Whose jobs may use this machine's internet connection: 'owner' or 'everyone' (the owner check is the caller's).
     * Its offers say it (jobs/offers.js network_for), so a change reports them again at once.
     */
    async function setNetworkFor(deviceId, value) {
        const row = await db.maybe('UPDATE devices SET network_for = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, value, iso(now())]);
        if (row) changed();
        return row;
    }
    /** Every live machine whose owner lends its browser desks or desktops to other people (Run's placement; the live checks are the caller's). */
    async function listSharedDesks() {
        return db.many('SELECT * FROM devices WHERE revoked_at IS NULL AND (shared_desks = true OR shared_desktops = true) ORDER BY created_at');
    }
    /**
     * The roles a machine has for the network (plan L34, step M4): the owner's choice, checked against the
     * catalogue (server/machine-roles.js) and stored whole. The Link reads them on its next check-in.
     * The owner's check is the caller's.
     */
    async function setMachineRoles(deviceId, roles) {
        const wanted = machineRoles.normalise(roles);
        return db.maybe('UPDATE devices SET roles = $2::jsonb, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *',
            [deviceId, JSON.stringify(wanted), iso(now())]);
    }
    /** The name the owner gave a machine (plan L34). The owner's check is the caller's. */
    async function renameMachine(deviceId, name) {
        return db.maybe('UPDATE devices SET name = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *',
            [deviceId, name, iso(now())]);
    }
    /**
     * The machine's online state, as Network publishes it (plan L34: the hub's network.machine.online and
     * network.machine.offline events). Bot is the registry, so Bot is the one that knows; Network turns the
     * change into an event. A Network that does not answer loses the event, never the machine's state.
     */
    async function reportMachineStatus(device, online) {
        if (!nodes || !device) return null;
        // One report per change: a machine that reconnects is one more offline and one more online, never two of
        // the same (Network publishes an event for each report).
        if (reportedState.get(device.id) === !!online) return null;
        reportedState.set(device.id, !!online);
        const owner = device.owner_subject || await ownerOf(device);
        if (!owner) return null;
        try {
            return await nodes.status({
                machine_id: device.id, principal_id: device.node_principal || null,
                owner, online: !!online, at: iso(now()),
            });
        } catch (e) {
            log.warn(`[Bot] the machine's state for Network: ${e.message}`);
            return null;
        }
    }
    /** How many jobs the machine runs right now (plan L34: what the hub shows). */
    async function runningJobs(deviceId) {
        const row = await db.one('SELECT count(*)::int AS n FROM run_jobs WHERE node_id = $1 AND state = $2', [deviceId, 'running']);
        return Number(row && row.n ? row.n : 0);
    }
    /**
     * The jobs that ran on the machine (plan 8.2, the Link hub, 12-09): the owner's own in the last `days`, newest first,
     * with what each was, how it ended and how long it took; other people's jobs (a machine lent with shared_jobs) only
     * as a count, never who or what.
     */
    async function recentJobs(deviceId, owner, { limit = 20, days = 30 } = {}) {
        const since = now() - days * 86400000;
        const mineOf = [deviceId, owner, `user:${owner}`, since];
        const rows = await db.many(`SELECT id, class, state, provider, created_at, finished_at, wall_ms, exit_reason, exit_code FROM run_jobs
            WHERE node_id = $1 AND (subject = $2 OR subject = $3) AND created_at >= $4 ORDER BY created_at DESC LIMIT $5`, [...mineOf, Math.max(1, Math.min(50, limit))]);
        const others = await db.one(`SELECT count(*)::int AS n FROM run_jobs
            WHERE node_id = $1 AND subject IS DISTINCT FROM $2 AND subject IS DISTINCT FROM $3 AND created_at >= $4`, mineOf);
        const iso2 = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
        return {
            days,
            jobs: rows.map((j) => ({
                id: j.id, class: j.class, state: j.state, provider: j.provider || null,
                created_at: iso2(j.created_at), finished_at: iso2(j.finished_at),
                wall_ms: j.wall_ms == null ? null : Number(j.wall_ms), exit_reason: j.exit_reason || null,
                exit_code: j.exit_code == null ? null : Number(j.exit_code),
            })),
            others: Number(others && others.n ? others.n : 0),
        };
    }

    // ── Desk leases (contracts 0.223.0 bot.desk-lease@1, the Desks plan's D6) ──────────────────────────────────────
    const leaseOut = (r) => (r ? {
        machine_id: r.device_id, desk: r.desk, session: r.session_id, owner: r.owner_subject, kind: r.kind,
        width: Number(r.width), height: Number(r.height), shared: !!r.shared, created_at: new Date(r.created_at).toISOString(),
    } : null);
    /** The jobs Bot holds on a machine now (queued there, placed or running; a lost one holds none, as jobs/offers.js), read through q. */
    async function jobsOn(q, deviceId) {
        const { LOST } = require('../jobs/store');
        return Number((await q.one(`SELECT count(*)::int AS n FROM run_jobs r WHERE node_id = $1 AND state IN ('queued', 'placed', 'running') AND NOT COALESCE(${LOST('r', '$2')}, false)`,
            [deviceId, now()])).n);
    }
    const deskLeases = {
        async get(deviceId, desk) { return leaseOut(await db.maybe('SELECT * FROM desk_leases WHERE device_id = $1 AND desk = $2', [deviceId, desk])); },
        async forSession(sessionId) { return leaseOut(await db.maybe('SELECT * FROM desk_leases WHERE session_id = $1', [sessionId])); },
        async origins(deviceId, desk) {
            const row = await db.maybe('SELECT task_origins FROM desk_leases WHERE device_id = $1 AND desk = $2', [deviceId, desk]);
            return row && row.task_origins != null ? (typeof row.task_origins === 'string' ? JSON.parse(row.task_origins) : row.task_origins) : null;
        },
        async count(deviceId) { return Number((await db.one('SELECT count(*)::int AS n FROM desk_leases WHERE device_id = $1', [deviceId])).n); },
        /** The room the leases take, in half desks: a browser desk 1, a whole desktop 2 (the Link's own count). */
        async cost(deviceId) {
            return Number((await db.one("SELECT COALESCE(sum(CASE WHEN kind = 'desktop' THEN 2 ELSE 1 END), 0)::int AS n FROM desk_leases WHERE device_id = $1", [deviceId])).n);
        },
        async list(deviceId) { return (await db.many('SELECT * FROM desk_leases WHERE device_id = $1 ORDER BY created_at', [deviceId])).map(leaseOut); },
        /**
         * The lease, or null when the desk is someone else's already (the caller answers 409). With room { max, running,
         * ahead, jobCost } (half desks) the machine's row is locked, and its leases and the jobs Bot holds there (jobCost
         * each) are counted under that lock, the one every job written to the machine takes (jobs/store.js put, requeue):
         * two sessions never both take its last room, and a job written before the lock is never missed. ahead is the room
         * held for the people ahead in line. → { noRoom: true } when the lease would not fit.
         */
        async create({ deviceId, desk, session, owner, width, height, shared, origins = null, kind = 'browser', room = null }) {
            return db.tx(async (t) => {
                if (room) {
                    await t.maybe('SELECT id FROM devices WHERE id = $1 FOR UPDATE', [deviceId]);
                    const leased = Number((await t.one("SELECT COALESCE(sum(CASE WHEN kind = 'desktop' THEN 2 ELSE 1 END), 0)::int AS n FROM desk_leases WHERE device_id = $1", [deviceId])).n);
                    const jobs = room.jobCost ? room.jobCost * await jobsOn(t, deviceId) : 0;
                    if (Math.max(room.running, leased) + jobs + room.ahead + (kind === 'desktop' ? 2 : 1) > room.max) return { noRoom: true };
                }
                const r = await t.maybe(
                    `INSERT INTO desk_leases (device_id, desk, session_id, owner_subject, kind, width, height, shared, task_origins, created_at)
                     VALUES ($1, $2, $3, $4, $10, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING RETURNING *`,
                    [deviceId, desk, session, owner, width, height, !!shared, origins === null ? null : JSON.stringify(origins), iso(now()), kind === 'desktop' ? 'desktop' : 'browser']);
                return leaseOut(r);
            });
        },
        async remove(deviceId, desk) { return leaseOut(await db.maybe('DELETE FROM desk_leases WHERE device_id = $1 AND desk = $2 RETURNING *', [deviceId, desk])); },
        /** The jobs Bot holds on the machine now (queued there, placed or running; a lost one holds none, as jobs/offers.js). */
        async jobsOn(deviceId) { return jobsOn(db, deviceId); },
        /** The people waiting for a desk on the machine, first first: those who asked again within holdMs. */
        async queue(deviceId, holdMs) {
            return (await db.many('SELECT owner_subject FROM desk_queue WHERE device_id = $1 AND seen_at > $2 ORDER BY joined_at, owner_subject',
                [deviceId, iso(now() - holdMs)])).map((r) => r.owner_subject);
        },
        /** The person takes (or keeps) their one place on the machine; a place not asked for within holdMs is given up. */
        async wait(deviceId, owner, session, holdMs) {
            await db.query('DELETE FROM desk_queue WHERE device_id = $1 AND seen_at <= $2', [deviceId, iso(now() - holdMs)]);
            await db.query(`INSERT INTO desk_queue (device_id, owner_subject, session_id, joined_at, seen_at) VALUES ($1, $2, $3, $4, $4)
                ON CONFLICT (device_id, owner_subject) DO UPDATE SET session_id = EXCLUDED.session_id, seen_at = EXCLUDED.seen_at`, [deviceId, owner, session, iso(now())]);
        },
        async leaveQueue(deviceId, owner) { await db.query('DELETE FROM desk_queue WHERE device_id = $1 AND owner_subject = $2', [deviceId, owner]); },
    };
    /** Let the owner's agent use this machine's computer plugin, or stop it (the owner check is the caller's). */
    async function setAgentComputer(deviceId, value) {
        return db.maybe('UPDATE devices SET agent_computer = $2, updated_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [deviceId, !!value, iso(now())]);
    }
    /** Whose machine a device is: a worker machine's owner, else its (first) robot's owner; null when neither. */
    async function ownerOf(device) {
        if (!device) return null;
        if (device.owner_subject) return device.owner_subject;
        const robotId = json(device.robot_ids, [])[0];
        const robot = robotId ? await getRobot(robotId) : null;
        return robot ? robot.owner_subject : null;
    }
    /**
     * Issue (or re-issue) a device's WHIP publish key, a new ingest key of its robot's OpenRestream stream: the new
     * key replaces the old one, which stops working. → { device, publish_key, whip_url?, profile }, the key
     * shown this once; without OpenRestream configured { device, video: 'not_configured', profile }.
     */
    async function issuePublishKey(id) {
        const live = await db.maybe('SELECT * FROM devices WHERE id = $1 AND revoked_at IS NULL', [id]);
        if (!live) fail(404, 'bot.device_not_found', 'no live device');
        const robotIds = json(live.robot_ids, []);
        // A phone (kind 'phone') serves no robot, so there is no stream key to issue for it.
        const robot = robotIds.length ? await getRobot(robotIds[0]) : null;
        const issued = await newStreamKey(robot);
        const device = await db.tx(async (t) => {
            if (issued) await keepStream(t, robot.id, issued.streamId, id);
            return t.maybe(
                `UPDATE devices SET publish_key_hint = CASE WHEN $2 THEN $3 ELSE publish_key_hint END, updated_at = $4
                 WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
                [id, !!issued, issued ? issued.hint : null, iso(now())]);
        });
        if (!device) fail(404, 'bot.device_not_found', 'no live device');
        if (robot) await paired(robot.id);   // a Network-paired machine's first key (and any later one)
        const profile = robot ? await getProfile(db, robot.profile_id) : null;
        return { device, ...videoKey(issued), profile: profile ? profile.profile : null };
    }
    /** Persist what a Network-paired device declares (kind, drivers, capabilities, agent_version): only the given fields. */
    /** What the machine is (Link v0.66), already bounded by server/machine-specs.js. */
    /** Official or community (12-13): only the owner rank calls this (the route checks). Placement follows at once. */
    async function setOfficial(id, official, by) {
        const row = await db.maybe('UPDATE devices SET official = $2, official_at = $3, official_by = $4 WHERE id = $1 AND revoked_at IS NULL RETURNING *',
            [id, !!official, iso(now()), String(by || '').slice(0, 64) || null]);
        if (row) changed();
        return row;
    }
    /** Every machine that serves other people (browser desks, desktops or jobs), official first. */
    async function listSharedNodes() {
        return db.many(`SELECT * FROM devices WHERE revoked_at IS NULL AND (shared_desks OR shared_desktops OR shared_jobs)
            ORDER BY official DESC, created_at, id`);
    }
    async function setSpecs(id, specs) {
        return db.maybe('UPDATE devices SET specs = $2::jsonb, specs_at = $3 WHERE id = $1 AND revoked_at IS NULL RETURNING *', [id, JSON.stringify(specs), iso(now())]);
    }
    async function updateDeclared(id, { kind, drivers, capabilities, agent_version: agentVersion }) {
        if (capabilities) changed();
        return db.maybe(
            `UPDATE devices SET kind = COALESCE($2, kind), drivers = COALESCE($3::jsonb, drivers), capabilities = COALESCE($4::jsonb, capabilities),
                agent_version = CASE WHEN $5 THEN $6 ELSE agent_version END, updated_at = $7
             WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
            [id, kind ?? null, drivers ? JSON.stringify(drivers) : null, capabilities ? JSON.stringify(capabilities) : null,
                agentVersion !== undefined, agentVersion ?? null, iso(now())]);
    }
    /**
     * Keep the machine's latest fleet reading and when Bot stored it (Codes C9c). The reading is already bounded by
     * server/fleet.js; this is the row. A machine that has stopped beating keeps its last reading, and fleet_at says
     * how old it is.
     */
    async function setFleet(id, fleet) {
        changed();
        return db.maybe(
            `UPDATE devices SET fleet = $2::jsonb, fleet_at = $3, updated_at = $3
             WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
            [id, JSON.stringify(fleet), iso(now())]);
    }
    // ── The guided first run (OpenVibe Link's `openvibe-link`, docs/install.md#first-run) ──────────────
    // One row per device and step, from the `link.first_run` telemetry events the Link already sends. The fields are
    // an allowlist: a path, a username or an address is never stored even if a buggy client sends one.
    const FIRST_RUN_STEPS = new Set(['installed', 'paired', 'self_check', 'first_job']);
    const firstRunNumber = (v) => (Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? Math.floor(v) : undefined);
    const firstRunText = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null : null);
    function firstRunInfo(fields) {
        const info = {};
        const arch = firstRunText(fields.arch, 24);
        if (arch) info.arch = arch;
        for (const key of ['cpus', 'memory_total_bytes', 'memory_free_bytes', 'disk_total_bytes', 'disk_free_bytes']) {
            const n = firstRunNumber(fields[key]);
            if (n !== undefined) info[key] = n;
        }
        return info;
    }
    /**
     * Store the first-run steps in a telemetry frame. A resent step updates its time (the newest run wins); an event
     * that is not `link.first_run` with a known step is ignored, never an error for the caller.
     */
    async function recordFirstRun(deviceId, events) {
        if (!Array.isArray(events) || !deviceId) return 0;
        let stored = 0;
        for (const event of events) {
            if (!event || event.name !== 'link.first_run' || !event.fields || typeof event.fields !== 'object') continue;
            const step = firstRunText(event.fields.step, 20);
            if (!FIRST_RUN_STEPS.has(step)) continue;
            const ts = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : now();
            // A clock far in the future would make every duration meaningless; keep it on this side of the present.
            const at = iso(Math.min(Math.max(ts, Date.UTC(2020, 0, 1)), now() + 5 * 60_000));
            const reason = step === 'self_check' ? firstRunText(event.fields.reason, 240) : null;
            const ok = step === 'self_check' && typeof event.fields.ok === 'boolean' ? event.fields.ok : null;
            const info = step === 'first_job' ? firstRunInfo(event.fields) : {};
            await db.query(
                `INSERT INTO device_first_run (device_id, step, at, agent_version, os, ok, reason, info, received_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
                 ON CONFLICT (device_id, step) DO UPDATE SET at = EXCLUDED.at, agent_version = EXCLUDED.agent_version,
                     os = EXCLUDED.os, ok = EXCLUDED.ok, reason = EXCLUDED.reason, info = EXCLUDED.info,
                     received_at = EXCLUDED.received_at`,
                [deviceId, step, at, firstRunText(event.fields.version, 40), firstRunText(event.fields.os, 24), ok, reason,
                    JSON.stringify(info), iso(now())]);
            stored++;
        }
        return stored;
    }
    /** What the machine's first job found (the machines page), or null when it has not run yet. */
    async function firstRunOf(deviceId) {
        return db.maybe("SELECT step, at, agent_version, os, ok, reason, info FROM device_first_run WHERE device_id = $1 AND step = 'first_job'", [deviceId]);
    }
    /** Every stored first-run step, for the admin funnel (the page counts and times them). */
    async function firstRunFunnel() {
        return db.many('SELECT device_id, step, at, agent_version, os, ok, reason, info FROM device_first_run ORDER BY at, device_id, step');
    }

    /** Revoke a Network-paired device's principal on Network too (null: Network no longer knows it). */
    async function revokeNode(principalId) {
        if (!nodes) fail(503, 'bot.network_unavailable', 'Network-paired machines are not configured here');
        return nodes.revoke(principalId);
    }

    async function touchSeen(id) { await db.query('UPDATE devices SET last_seen = $2 WHERE id = $1', [id, iso(now())]); }

    async function setOnline(device, online) {
        changed();
        const robotIds = json(device.robot_ids, []);
        const at = iso(now());
        await db.tx(async (t) => {
            if (online) await t.query('UPDATE devices SET last_seen = $2 WHERE id = $1', [device.id, at]);
            // The owner rides along (contracts 0.192.0): OpenVibe.Quest credits "Bring a robot online" from it.
            const owners = new Map(robotIds.length ? (await t.many('SELECT id, owner_subject FROM robots WHERE id = ANY($1::text[])', [robotIds])).map((r) => [r.id, r.owner_subject]) : []);
            for (const robotId of robotIds) {
                const owner = owners.get(robotId);
                await emit(t, online ? 'bot.robot.online' : 'bot.robot.offline', { type: 'robot', id: robotId },
                    { robot_id: robotId, device_id: device.id, ...(/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(owner || '')) ? { owner } : {}) });
            }
        });
    }

    // ── Turn queue (ADR-043 decision 8) ───────────────────────────────────────────────────────────
    const turnMs = (robot) => { const l = json(robot.limits, {}); return Number(l.turn_ms) > 0 ? Number(l.turn_ms) : config.control.queueTurnMs; };
    const turnBudget = (robot) => { const l = json(robot.limits, {}); return Number(l.turn_budget) > 0 ? Number(l.turn_budget) : config.control.queueTurnBudget; };
    // Listeners told when a turn ends (it ran out, or its holder left) before the next one starts: the hub halts the
    // robot (server/realtime.js), so nothing the last driver sent carries on into the next person's turn.
    const handoffListeners = new Set();
    const onHandoff = (fn) => { handoffListeners.add(fn); return () => handoffListeners.delete(fn); };
    // A robot's control epoch: one more each time a turn ends or its holder leaves, bumped in the same synchronous step
    // that sends the handoff halt (the listeners). prepare() notes it before its first await; the hub sends a queue
    // driver's command only if it is unchanged then, so a command decided under a turn never reaches the robot after
    // that turn's halt (the race: its gate read the turn, the sweep ended the turn and halted the robot during the gate's
    // later awaits, and the command followed the halt). In memory: Bot is one process.
    const epochs = new Map();
    const epochOf = (robotId) => epochs.get(robotId) || 0;
    const handedOff = (robotId, from, reason) => {
        // Milliseconds on Bot's clock (contracts 0.213.0 turn_epoch): it keeps rising across a restart, and two changes in
        // one millisecond still differ.
        epochs.set(robotId, Math.max(epochOf(robotId) + 1, now()));
        if (epochs.size > 10000) epochs.delete(epochs.keys().next().value);
        for (const fn of handoffListeners) { try { fn(robotId, { from, reason }); } catch { /* a listener never breaks the caller */ } }
    };
    // Owner takeover: an owner or operator driving a queue robot while someone holds the turn pauses the turn (its clock
    // stops) and halts the robot before their command, through the handoff path (reason owner_takeover: the epoch moves,
    // so the holder's commands still in the gate never follow). The turn resumes OWNER_IDLE_MS after their last command,
    // or at once when they give it back (giveBack), with the paused time added to its end. In memory, like the epochs:
    // after a restart a paused turn resumes at the next sweep.
    const OWNER_IDLE_MS = 15000;
    const ownerSeen = new Map();   // robotId → { at, subject, role }
    const resumeListeners = new Set();
    const onResume = (fn) => { resumeListeners.add(fn); return () => resumeListeners.delete(fn); };
    // Told when the next person in line gets their turn (the hub's "your turn" notification), after the row is theirs.
    const turnStartListeners = new Set();
    const onTurnStart = (fn) => { turnStartListeners.add(fn); return () => turnStartListeners.delete(fn); };
    // bot.turn.started / bot.turn.ended (contracts 0.453.0): a robot's line in events and the owner's webhooks. Neither
    // names the person (no member learns the driver's subject); emitted after the change, never blocking the gate.
    function emitTurn(eventType, robot, payload) {
        db.tx(async (t) => emit(t, eventType, { type: 'robot', id: robot.id },
            { robot_id: robot.id, ...(USER_SUBJECT.test(String(robot.owner_subject || '')) ? { owner: robot.owner_subject } : {}), ...payload }))
            .catch((e) => log.warn(`[Bot] ${eventType}: ${e.message}`));
    }
    const isGuest = (subject) => String(subject || '').startsWith('gst_');
    async function takeOver(robotId, subject, role) {
        ownerSeen.set(robotId, { at: now(), subject, role });
        if (ownerSeen.size > 10000) ownerSeen.delete(ownerSeen.keys().next().value);
        const paused = await db.maybe(`UPDATE robot_queue SET paused_at = $2, paused_by = $3 WHERE robot_id = $1 AND state = 'active' AND paused_at IS NULL RETURNING subject`,
            [robotId, iso(now()), role]);
        if (paused) handedOff(robotId, paused.subject, 'owner_takeover');
        return !!paused;
    }
    async function giveBack(robotId) {
        ownerSeen.delete(robotId);
        return await currentTurn(robotId);
    }
    // A robot that cannot move now (its own report: not armed, its STOP held, remote drivers off, its link down, or its
    // device gone) holds the queue (Maticus, 11-23: a viewer's turn ran out while the phone refused every command). The
    // turn in progress pauses with its time kept, and no new turn starts until the robot is ready again. The hub
    // (server/realtime.js) sets it from the robot's report; in memory, like the owner's pauses.
    const robotHeld = new Map();   // robotId → { why, since }
    const READY_WORDS = {
        offline: 'the robot is offline', stop: 'the robot\'s own STOP is on', not_armed: 'the robot is not armed yet',
        remote_off: 'remote driving is off on the robot', link_down: 'the robot\'s link to its body is down',
    };
    const heldWords = (robotId) => { const h = robotHeld.get(robotId); return h ? READY_WORDS[h.why] || 'the robot is not ready' : ''; };
    /** Hold or release a robot's queue: `why` is a READY_WORDS key, or null when the robot is ready. → true when it changed. */
    async function holdQueue(robotId, why) {
        const was = robotHeld.get(robotId);
        if ((was ? was.why : null) === (why || null)) return false;
        if (why) robotHeld.set(robotId, { why, since: now() }); else robotHeld.delete(robotId);
        if (robotHeld.size > 10000) robotHeld.delete(robotHeld.keys().next().value);
        await currentTurn(robotId);
        return true;
    }
    /** The active turn for a robot, expiring it and promoting the oldest waiting row when it has ended. */
    async function currentTurn(robotId, q = db) {
        const robot = await q.maybe('SELECT * FROM robots WHERE id = $1', [robotId]);
        if (!robot) return null;
        let active = await q.maybe(`SELECT * FROM robot_queue WHERE robot_id = $1 AND state = 'active'`, [robotId]);
        const held = robotHeld.get(robotId);
        if (held && active && !active.paused_at) {
            // The robot cannot move: the turn waits with its clock stopped (no halt: nothing can move it now).
            const paused = await q.maybe(`UPDATE robot_queue SET paused_at = $3, paused_by = 'robot' WHERE robot_id = $1 AND subject = $2 AND state = 'active' AND paused_at IS NULL RETURNING *`,
                [robotId, active.subject, iso(now())]);
            return paused || active;
        }
        if (active && active.paused_at && active.paused_by === 'robot') {
            if (held) return active;
            const pausedMs = Math.max(0, now() - new Date(active.paused_at).getTime());
            const resumed = await q.maybe(`UPDATE robot_queue SET paused_at = NULL, paused_by = NULL, turn_ends_at = turn_ends_at + make_interval(secs => $3::double precision / 1000)
                WHERE robot_id = $1 AND subject = $2 AND state = 'active' AND paused_at IS NOT NULL RETURNING *`, [robotId, active.subject, pausedMs]);
            if (resumed) for (const fn of resumeListeners) { try { fn(robotId, { subject: resumed.subject }); } catch { /* a listener never breaks the caller */ } }
            return resumed || await q.maybe(`SELECT * FROM robot_queue WHERE robot_id = $1 AND state = 'active'`, [robotId]);
        }
        if (active && active.paused_at) {
            // Paused by an owner or operator: it waits, clock stopped, until they have been idle OWNER_IDLE_MS or gave it back.
            const seen = ownerSeen.get(robotId);
            if (seen && now() - seen.at < OWNER_IDLE_MS) return active;
            const pausedMs = Math.max(0, now() - new Date(active.paused_at).getTime());
            const resumed = await q.maybe(`UPDATE robot_queue SET paused_at = NULL, paused_by = NULL, turn_ends_at = turn_ends_at + make_interval(secs => $3::double precision / 1000)
                WHERE robot_id = $1 AND subject = $2 AND state = 'active' AND paused_at IS NOT NULL RETURNING *`, [robotId, active.subject, pausedMs]);
            if (resumed) {
                ownerSeen.delete(robotId);
                for (const fn of resumeListeners) { try { fn(robotId, { subject: resumed.subject }); } catch { /* a listener never breaks the caller */ } }
            }
            active = resumed || await q.maybe(`SELECT * FROM robot_queue WHERE robot_id = $1 AND state = 'active'`, [robotId]);
        }
        if (active && new Date(active.turn_ends_at).getTime() > now()) return active;
        if (active) {
            // Only the caller that ends the turn reports it (two at once both read it active).
            const ended = await q.maybe(`UPDATE robot_queue SET state = 'done' WHERE robot_id = $1 AND subject = $2 AND state = 'active' RETURNING subject, commands_used`, [robotId, active.subject]);
            if (ended) {
                handedOff(robotId, active.subject, 'turn_ended');
                emitTurn('bot.turn.ended', robot, { reason: 'turn_ended', guest: isGuest(active.subject), presses_used: Number(ended.commands_used) || 0 });
            }
        }
        if (held) return null;   // no turn starts while the robot cannot move
        const next = await q.maybe(`SELECT * FROM robot_queue WHERE robot_id = $1 AND state = 'waiting' ORDER BY lane DESC, joined_at LIMIT 1 FOR UPDATE`, [robotId]);
        if (!next) return null;
        const at = now();
        // A guest's turn may be shorter than a signed-in person's (limits.guest_turn_ms, the owner's Taking turns card).
        const own = json(robot.limits, {});
        const length = isGuest(next.subject) && Number(own.guest_turn_ms) > 0 ? Number(own.guest_turn_ms) : turnMs(robot);
        // Only the caller that promotes reports it (two at once both read the same waiting row).
        const promoted = await q.maybe(`UPDATE robot_queue SET state = 'active', turn_started_at = $3, turn_ends_at = $4, commands_used = 0 WHERE robot_id = $1 AND subject = $2 AND state = 'waiting' RETURNING subject`,
            [robotId, next.subject, iso(at), iso(at + length)]);
        if (promoted) {
            const waiting = Number(await q.value(`SELECT count(*)::int FROM robot_queue WHERE robot_id = $1 AND state = 'waiting'`, [robotId])) || 0;
            emitTurn('bot.turn.started', robot, { ends_at: iso(at + length), guest: isGuest(next.subject), waiting });
            const info = { subject: next.subject, joinedAt: new Date(next.joined_at).getTime(), endsAt: at + length, robot };
            for (const fn of turnStartListeners) { try { fn(robotId, info); } catch { /* a listener never breaks the caller */ } }
        }
        return { ...next, state: 'active', turn_started_at: iso(at), turn_ends_at: iso(at + length), commands_used: 0 };
    }
    /** Every guest's place (`gst_…`): their sockets died with the last process, so nobody would ever drive them. */
    async function dropGuests() {
        const n = await db.value(`WITH gone AS (DELETE FROM robot_queue WHERE subject LIKE 'gst\\_%' RETURNING 1) SELECT count(*)::int FROM gone`);
        return Number(n) || 0;
    }
    /**
     * A person's lane in a robot's line (0 anyone, 1 a follower of the owner's channel, 2 a subscriber), where the owner
     * turned the fast lane on; a guest is always 0. The answer of `lanes` (Network's follows, Billing's entitlement),
     * never fatal: a read that fails is lane 0.
     */
    async function laneFor(robotId, subject) {
        if (!lanes || isGuest(subject) || !/^usr_/.test(String(subject || ''))) return 0;
        const robot = await getRobot(robotId);
        const own = robot ? json(robot.limits, {}) : {};
        if (!robot || (!own.lane_followers && !own.lane_subscribers) || subject === robot.owner_subject) return 0;
        try {
            if (own.lane_subscribers && await lanes.subscribes(subject, robot.owner_subject)) return 2;
            if (own.lane_followers && await lanes.follows(subject, robot.owner_subject)) return 1;
        } catch (e) { log.warn(`[Bot] fast lane for ${robotId}: ${e.message}`); }
        return 0;
    }
    async function joinQueue(robotId, subject) {
        const outUntil = timedOutUntil(robotId, subject);
        if (outUntil) fail(403, 'bot.timed_out', `You are timed out on this robot for ${Math.max(1, Math.ceil((outUntil - now()) / 60000))} more minute(s).`);
        const at = iso(now());
        const lane = await laneFor(robotId, subject);
        await db.query(`INSERT INTO robot_queue (robot_id, subject, joined_at, state, lane) VALUES ($1, $2, $3, 'waiting', $4)
            ON CONFLICT (robot_id, subject) DO NOTHING`, [robotId, subject, at, lane]);
        await currentTurn(robotId);
        return queueState(robotId, subject);
    }
    /**
     * Leave the queue: remove the person's row (waiting or the active turn) and, when their turn ends,
     * promote the oldest waiting one. Returns the leaver's view of the queue (null/mostly empty when gone).
     */
    async function leaveQueue(robotId, subject) {
        const robot = await getRobot(robotId);
        if (!robot) fail(404, 'bot.robot_not_found', 'no such robot');
        const gone = await db.maybe('DELETE FROM robot_queue WHERE robot_id = $1 AND subject = $2 RETURNING state, commands_used', [robotId, subject]);
        if (gone && gone.state === 'active') {
            handedOff(robotId, subject, 'turn_left');
            emitTurn('bot.turn.ended', robot, { reason: 'turn_left', guest: isGuest(subject), presses_used: Number(gone.commands_used) || 0 });
        }
        await currentTurn(robotId);
        return queueState(robotId, subject);
    }
    async function queueState(robotId, subject) {
        const robot = await getRobot(robotId);
        if (!robot) return null;
        const active = await currentTurn(robotId);
        const mine = await db.maybe('SELECT * FROM robot_queue WHERE robot_id = $1 AND subject = $2', [robotId, subject]);
        let position = null;
        if (mine && mine.state === 'waiting') {
            // Ahead of me: a higher lane, or my lane and joined no later than me.
            const n = await db.value(`SELECT count(*)::int FROM robot_queue WHERE robot_id = $1 AND state = 'waiting'
                AND (lane > $3 OR (lane = $3 AND joined_at <= $2))`, [robotId, mine.joined_at, Number(mine.lane) || 0]);
            position = Number(n);
        }
        return {
            robot_id: robotId, subject: subject || null, active: !!(active && active.subject === subject),
            turn_ends_at: active ? iso(new Date(active.turn_ends_at).getTime()) : null,
            // An owner or operator has taken over: the turn is paused (its clock stopped) and resumes after they stop.
            paused: active && active.paused_at ? (active.paused_by === 'robot'
                ? { by: 'robot', why: (robotHeld.get(robotId) || {}).why || null, words: heldWords(robotId) || null, since: iso(new Date(active.paused_at).getTime()) }
                : { by: active.paused_by || 'owner', since: iso(new Date(active.paused_at).getTime()), resumes_after_idle_ms: OWNER_IDLE_MS }) : null,
            // No turn runs while the robot cannot move: the line waits, and says why.
            held: robotHeld.has(robotId) ? { why: robotHeld.get(robotId).why, words: heldWords(robotId) } : null,
            position: active && active.subject === subject ? 0 : position,
            // The reader's own lane: 2 a subscriber, 1 a follower (the owner's fast lane), else 0.
            lane: mine ? Number(mine.lane) || 0 : 0,
            budget: turnBudget(robot),
            used: active && active.subject === subject ? active.commands_used : 0,
        };
    }
    async function consumeTurn(robotId, subject) {
        const active = await currentTurn(robotId);
        if (!active || active.subject !== subject) return { ok: false, code: 'bot.not_your_turn' };
        if (active.paused_at) return { ok: false, code: active.paused_by === 'robot' ? 'bot.robot_not_ready' : 'bot.owner_control' };
        const robot = await getRobot(robotId);
        if (active.commands_used >= turnBudget(robot)) return { ok: false, code: 'bot.turn_budget' };
        // Only a turn that is still active spends (the sweep may have ended it since it was read).
        const spent = await db.maybe(`UPDATE robot_queue SET commands_used = commands_used + 1 WHERE robot_id = $1 AND subject = $2 AND state = 'active' RETURNING 1 AS ok`, [robotId, subject]);
        return spent ? { ok: true } : { ok: false, code: 'bot.not_your_turn' };
    }
    /** Expire ended turns and promote the next waiting person; returns the robots that changed. */
    async function sweepQueues() {
        const changed = new Set();
        const ended = await db.many(`SELECT DISTINCT robot_id FROM robot_queue WHERE state = 'active' AND (turn_ends_at <= $1 OR paused_at IS NOT NULL)`, [iso(now())]);
        for (const r of ended) {
            const before = await db.maybe(`SELECT subject, paused_at FROM robot_queue WHERE robot_id = $1 AND state = 'active'`, [r.robot_id]);
            const after = await currentTurn(r.robot_id);
            // A turn still paused and still the same holder changed nothing a panel shows.
            if (!(before && before.paused_at && after && after.paused_at && after.subject === before.subject)) changed.add(r.robot_id);
        }
        const idle = await db.many(`SELECT DISTINCT q.robot_id FROM robot_queue q WHERE q.state = 'waiting'
            AND NOT EXISTS (SELECT 1 FROM robot_queue a WHERE a.robot_id = q.robot_id AND a.state = 'active')`);
        for (const r of idle) { await currentTurn(r.robot_id); changed.add(r.robot_id); }
        return [...changed];
    }

    // ── Audit (ADR-043 decision 9) ────────────────────────────────────────────────────────────────
    async function auditCommand(entry) {
        const at = iso(entry.at != null ? entry.at : now());
        const row = await db.maybe(
            `INSERT INTO command_audit (robot_id, device_id, operator_subject, operator_kind, role, kind, value, result, reason, latency_ms, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11) RETURNING id, at`,
            [entry.robotId, entry.deviceId || null, entry.subject || null, entry.operatorKind || null, entry.role || null, entry.kind || null,
                JSON.stringify(entry.value || {}), entry.result, entry.reason || null, Number.isFinite(entry.latencyMs) ? Math.round(entry.latencyMs) : null, at]);
        if (entry.result === 'refused') {
            await db.tx(async (t) => emit(t, 'bot.command.refused', { type: 'robot', id: entry.robotId },
                { robot_id: entry.robotId, kind: entry.kind || null, reason: entry.reason || null, role: entry.role || null }));
        }
        return row;
    }
    const mapAudit = (r) => ({
        id: Number(r.id), robot_id: r.robot_id, device_id: r.device_id, operator_subject: r.operator_subject,
        operator_kind: r.operator_kind, role: r.role, kind: r.kind, value: json(r.value, {}), result: r.result,
        reason: r.reason, latency_ms: r.latency_ms, at: iso(new Date(r.at).getTime()),
    });
    async function listAudit(robotId, { limit = 50 } = {}) {
        const rows = await db.many('SELECT * FROM command_audit WHERE robot_id = $1 ORDER BY id DESC LIMIT $2', [robotId, Math.min(200, Math.max(1, limit))]);
        return rows.map(mapAudit);
    }
    /** One page of the owner's audit, newest first, keyset on id (before = the last id seen). */
    async function listAuditPage(robotId, { before = null, limit = 50 } = {}) {
        const n = Math.min(200, Math.max(1, limit));
        const rows = before
            ? await db.many('SELECT * FROM command_audit WHERE robot_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3', [robotId, before, n])
            : await db.many('SELECT * FROM command_audit WHERE robot_id = $1 ORDER BY id DESC LIMIT $2', [robotId, n]);
        return rows.map(mapAudit);
    }
    async function pruneAudit(days = 30) {
        return db.exec('DELETE FROM command_audit WHERE at < $1', [iso(now() - days * 24 * 3600 * 1000)]);
    }

    // ── The control gate (ADR-043 decisions 5, 6, 8) ──────────────────────────────────────────────
    /**
     * The one place the effective limits are decided: the command gate clamps with it and the device's
     * `config` frame sends it, so they cannot disagree.
     *
     * The profile's `limits` are the defaults for everyone. Its `ceiling` (defaulting to the limits) is what
     * a *commissioned* robot's owner may raise max_speed/max_turn to; without commissioning the defaults
     * clamp exactly as they always did. max_command_ms is never raised: it bounds how long a command may run,
     * so the profile's value is its ceiling too.
     */
    const effectiveLimits = (robot, profile) => {
        const rl = json(robot.limits, {});
        const pl = (profile && profile.limits) || {};
        const pc = (profile && profile.ceiling) || {};
        const pSpeed = pl.max_speed != null ? pl.max_speed : 1;
        const pTurn = pl.max_turn != null ? pl.max_turn : 1;
        const pMs = pl.max_command_ms != null ? pl.max_command_ms : config.control.maxCommandMs;
        const cSpeed = pc.max_speed != null ? Math.max(pc.max_speed, pSpeed) : pSpeed;
        const cTurn = pc.max_turn != null ? Math.max(pc.max_turn, pTurn) : pTurn;
        const commissioned = !!robot.commissioned_at;
        const speedCap = commissioned ? cSpeed : pSpeed;
        const turnCap = commissioned ? cTurn : pTurn;
        const maxSpeed = rl.max_speed != null ? Math.min(rl.max_speed, speedCap) : pSpeed;
        const maxTurn = rl.max_turn != null ? Math.min(rl.max_turn, turnCap) : pTurn;
        const maxCommandMs = rl.max_command_ms != null ? Math.min(rl.max_command_ms, pMs) : pMs;
        const cooldownMs = rl.cooldown_ms != null ? rl.cooldown_ms : config.control.cooldownMs;
        return { maxSpeed, maxTurn, maxCommandMs, cooldownMs };
    };
    /** The limits a device enforces itself (the `config` frame): the effective ones, never the profile's alone. */
    /**
     * The owner's caps for whoever holds a turn and for guests, as the robot gets them in config.role_caps (contracts
     * 0.454.0): a top speed (already applied by the gate; the robot may show it) and a capped setting's highest option
     * (LOOI's speed stage: the phone clamps a turn's drive to it). Null when the owner set none.
     */
    const roleCaps = (robot, profile) => {
        const own = json(robot.limits, {});
        const settings = settingsOf(profile) || {};
        const capped = (o) => {
            const out = {};
            for (const [name, opt] of Object.entries(o || {})) if (settings[name] && settings[name].cap && Array.isArray(settings[name].options) && settings[name].options.includes(opt)) out[name] = opt;
            return Object.keys(out).length ? out : null;
        };
        const speed = (v) => (Number(v) > 0 && Number(v) < 1 ? Number(v) : null);
        const turn = { ...(speed(own.turn_speed) ? { max_speed: speed(own.turn_speed) } : {}), ...(capped(own.turn_settings) ? { settings: capped(own.turn_settings) } : {}) };
        const guestSpeed = speed(own.guest_speed) || speed(own.turn_speed);
        const guestSettings = capped(own.guest_settings) || capped(own.turn_settings);
        const guest = { ...(guestSpeed ? { max_speed: guestSpeed } : {}), ...(guestSettings ? { settings: guestSettings } : {}) };
        const caps = { ...(Object.keys(turn).length ? { turn } : {}), ...(Object.keys(guest).length ? { guest } : {}) };
        return Object.keys(caps).length ? caps : null;
    };
    const deviceLimits = (robot, profile) => {
        const eff = effectiveLimits(robot, profile);
        const hb = profile && profile.limits && profile.limits.heartbeat_ms != null ? profile.limits.heartbeat_ms : config.device.heartbeatMs;
        return { max_speed: eff.maxSpeed, max_turn: eff.maxTurn, max_command_ms: eff.maxCommandMs, heartbeat_ms: hb };
    };
    // Cooldown is measured from the last command sent (not from an acknowledgement), per operator and
    // kind; the owner is never cooldowned. Bounded so a flood of subjects cannot grow it without end.
    const lastCommandAt = new Map();
    const activeButtons = new Map();
    const markCooldown = (robotId, subject, kind) => {
        lastCommandAt.set(`${robotId}|${subject}|${kind}`, now());
        if (lastCommandAt.size > 4096) lastCommandAt.delete(lastCommandAt.keys().next().value);
    };
    // Headlights: at most two accepted in any rolling second, one budget per robot. Link keeps the same budget
    // with the owner's local controls; this one stops a browser double-click before it reaches the Node.
    const headlightAt = new Map();
    const spendHeadlight = (robotId, at) => {
        const seen = headlightAt.get(robotId) || [];
        if (seen.length >= 2 && at - seen[0] < 1000) return false;
        seen.push(at);
        if (seen.length > 2) seen.shift();
        headlightAt.set(robotId, seen);
        if (headlightAt.size > 4096) headlightAt.delete(headlightAt.keys().next().value);
        return true;
    };

    // A stream's stage (capability `stage`, driver `stage`) has no robot and no device, ever: it takes nothing, not even
    // halt, so a panel offers no Stop (Space is a game's A there) and nothing is refused as "the robot is offline".
    const noRobot = (profile) => !!(profile && Array.isArray(profile.capabilities) && profile.capabilities.includes('stage'));
    /**
     * The command kinds the robot's profile takes (`halt` always, except on a stage). A profile may also declare a custom action in
     * its open `mapping.actions` (LOOI's `headlight`): the panel action is gated like a command, but the robot-profile
     * contract keeps `commands` closed, so the mapping is where a driver's side action is declared.
     */
    const profileTakes = (profile, kind) => !noRobot(profile) && (kind === 'halt' || !!(profile && (
        (profile.commands && profile.commands[kind])
        || (profile.mapping && Array.isArray(profile.mapping.actions) && profile.mapping.actions.includes(kind))
        || (kind === 'setting' && settingsOf(profile)))));
    /**
     * What `role` may send to this robot: the owner's allowlist for the role (or the default), cut to the
     * kinds the profile takes. Every role that may drive also gets `halt`, which no allowlist removes.
     */
    /** A crowd robot's mixer settings (server/crowd/mixers.js configOf): the profile's drive axes, the owner's style,
     *  window and viewer cap (0.5 of each axis unless the owner set it). */
    const crowdConfig = (robot, profile = null) => {
        const c = (json(robot.limits, {}).crowd) || {};
        const axes = (profile && profile.commands && profile.commands.drive && profile.commands.drive.axes) || {};
        return { style: c.style || 'mixed', windowMs: c.window_ms || 250, cap: c.cap != null ? c.cap : 0.5, axes, ...(c.mixer ? { mixerId: c.mixer } : {}) };
    };
    const allowedFor = (robot, role, profile = null) => {
        const rl = json(robot.limits, {});
        const fromOwner = rl.allow && Array.isArray(rl.allow[role]) ? rl.allow[role] : null;
        // Headlights are the owner's and People Operators' only, whatever an allow list says: never the queue,
        // never a viewer. Every role that may drive also gets halt, which no allow list removes.
        const kinds = (fromOwner || DEFAULT_ALLOW[role] || []).filter((k) => k !== 'halt' && profileTakes(profile, k)
            && (k !== 'headlight' || role === 'owner' || role === 'mod' || role === 'operator')
            && (k !== 'setting' || role === 'owner' || role === 'mod'));
        return CONTROL_ROLES.has(role) && !noRobot(profile) ? [...kinds, 'halt'] : kinds;
    };

    /** An axis value: the schema's range, cut for drive by the owner's max_speed (or max_turn for a turn axis). */
    function axisValue(kind, axis, range, raw, eff) {
        const cap = kind !== 'drive' ? Infinity : TURN_AXES.has(axis) ? eff.maxTurn : eff.maxSpeed;
        const lo = Math.max(range[0], -cap);
        const hi = Math.min(range[1], cap);
        return clampNum(raw, lo, hi, clampNum(0, lo, hi));
    }
    function actuatorValue(name, a, x) {
        if (a.type === 'number') {
            if (typeof x !== 'number' || !Number.isFinite(x)) fail(422, 'bot.invalid_input', `${name} takes a number`);
            return clampNum(x, a.range[0], a.range[1]);
        }
        if (a.type === 'bool') {
            if (typeof x !== 'boolean') fail(422, 'bot.invalid_input', `${name} takes true or false`);
            return x;
        }
        if (a.type === 'rgb') {
            if (x == null || x === false) return null;   // off
            if (!x || typeof x !== 'object' || Array.isArray(x)) fail(422, 'bot.invalid_input', `${name} takes {r,g,b} (0–255) or null`);
            const out = { r: Math.round(clampNum(x.r, 0, 255)), g: Math.round(clampNum(x.g, 0, 255)), b: Math.round(clampNum(x.b, 0, 255)) };
            if (x.index != null) {
                if (!a.count || !Number.isInteger(x.index) || x.index < 0 || x.index >= a.count) fail(422, 'bot.invalid_input', `${name} index must be 0..${(a.count || 1) - 1}`);
                out.index = x.index;
            }
            return out;
        }
        // tone: {hz} or {note}, sent as {hz} inside the range; null, 0 or {hz:0} is off.
        if (!x) return null;
        if (typeof x !== 'object' || Array.isArray(x)) fail(422, 'bot.invalid_input', `${name} takes {note}, {hz} or null`);
        const hz = x.note != null ? noteToHz(x.note) : typeof x.hz === 'number' && Number.isFinite(x.hz) ? x.hz : null;
        if (hz == null) fail(422, 'bot.invalid_input', `${name} takes {note} (like "A4"), {hz} or null`);
        if (hz === 0) return null;
        return { hz: Math.round(clampNum(hz, a.hz[0], a.hz[1]) * 100) / 100 };
    }

    /**
     * Build the value the device gets from the operator's, by the profile's schema for the kind: only the
     * declared axes and actuator names, in the declared shapes, clamped to the declared ranges and the
     * owner's limits. Throws a 422 BotError for a value the device would refuse.
     */
    function buildValue(kind, value, eff, profile) {
        if (kind === 'halt') return {};
        const spec = profile.commands[kind];
        const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        if (kind === 'button') {
            const name = typeof v.name === 'string' ? v.name : '';
            if (!Object.hasOwn(spec.names, name)) fail(422, 'bot.command_not_allowed', 'this robot has no such button');
            if (Object.keys(v).some((k) => k !== 'name' && k !== 'state')) fail(422, 'bot.invalid_input', 'button takes only name and state');
            const hold = !!spec.names[name].hold;
            if (hold && !['down', 'up'].includes(v.state)) fail(422, 'bot.invalid_input', 'a hold button needs down or up');
            if (!hold && Object.hasOwn(v, 'state')) fail(422, 'bot.invalid_input', 'a plain button takes no state');
            return hold ? { name, state: v.state } : { name };
        }
        if (kind === 'setting') {
            // A request the robot validates and answers (it has the final say, and reports what is really in effect in
            // its telemetry): a declared name, and one of its declared options or none for an action.
            const settings = settingsOf(profile) || {};
            const name = typeof v.name === 'string' ? v.name : '';
            if (!Object.hasOwn(settings, name)) fail(422, 'bot.command_not_allowed', 'this robot has no such setting');
            if (Object.keys(v).some((k) => k !== 'name' && k !== 'value')) fail(422, 'bot.invalid_input', 'a setting takes only name and value');
            const s = settings[name];
            if (s.action) {
                if (Object.hasOwn(v, 'value')) fail(422, 'bot.invalid_input', `${name} takes no value`);
                return { name };
            }
            if (!s.options.some((o) => o === v.value)) fail(422, 'bot.invalid_input', `${name} is one of ${s.options.join(', ')}`);
            return { name, value: v.value };
        }
        if (kind === 'headlight') {
            // Explicit, never a toggle: exactly {"on": true|false}.
            if (Object.keys(v).length !== 1 || Object.keys(v)[0] !== 'on' || typeof v.on !== 'boolean') {
                fail(422, 'bot.invalid_input', 'headlight needs exactly on: true or false');
            }
            return { on: v.on };
        }
        if (kind === 'point') {
            if (Object.keys(v).some((k) => k !== 'x' && k !== 'y') ||
                typeof v.x !== 'number' || !Number.isFinite(v.x) || v.x < 0 || v.x > 1 ||
                typeof v.y !== 'number' || !Number.isFinite(v.y) || v.y < 0 || v.y > 1) {
                fail(422, 'bot.invalid_input', 'point needs x and y between 0 and 1');
            }
            return { x: v.x, y: v.y };
        }
        if (kind === 'drive') {
            // Every declared axis is sent; an absent one is 0, so a drive frame always says the whole motion.
            const out = {};
            for (const [axis, range] of Object.entries(spec.axes)) out[axis] = axisValue(kind, axis, range, v[axis] != null ? v[axis] : v[AXIS_ALIASES[axis]], eff);
            return out;
        }
        if (kind === 'ptz') {
            // Only the axes given move; the others stay where they are.
            const out = {};
            for (const [axis, range] of Object.entries(spec.axes)) if (v[axis] != null) out[axis] = axisValue(kind, axis, range, v[axis], eff);
            if (!Object.keys(out).length) fail(422, 'bot.invalid_input', `ptz needs one of ${Object.keys(spec.axes).join(', ')}`);
            return out;
        }
        if (kind === 'actuator') {
            const name = typeof v.name === 'string' ? v.name : '';
            if (!Object.prototype.hasOwnProperty.call(spec.names, name)) fail(422, 'bot.unknown_actuator', `this robot has no actuator ${name.slice(0, 24) || '(unnamed)'}`);
            return { name, value: actuatorValue(name, spec.names[name], v.value) };
        }
        if (kind === 'say') {
            const t = text(v.text, 'text', spec.max_chars);
            if (!t) fail(422, 'bot.invalid_input', 'say needs text');
            return { text: t };
        }
        // display: one of the declared modes, in the plugin's order of preference.
        const modes = new Set(spec.modes);
        if (modes.has('image_png_b64') && v.image_png_b64 != null) {
            const img = String(v.image_png_b64);
            if (!img || img.length > MAX_IMAGE_B64 || !BASE64_RE.test(img)) fail(422, 'bot.invalid_input', `image_png_b64 must be base64, at most ${MAX_IMAGE_B64} characters`);
            return { image_png_b64: img };
        }
        if (modes.has('face') && v.face != null) {
            const face = String(v.face).toLowerCase();
            if (!spec.faces.includes(face)) fail(422, 'bot.invalid_input', `face must be one of ${spec.faces.join(', ')}`);
            return { face };
        }
        const t = modes.has('text') ? text(v.text, 'text', spec.max_chars) : null;
        if (!t) fail(422, 'bot.invalid_input', `display needs ${spec.modes.join(' or ')}`);
        return { text: t };
    }

    /**
     * Why someone with no role on this robot may not send a command, in the words a panel shows (Maticus, 11-23: a
     * viewer waiting for a turn read "you are not an operator"). A signed-in person in a queue robot's line is
     * waiting for their turn, not refused; the codes are the ones clients already key on.
     */
    async function noRole(robot, subject) {
        if (robot.access_policy === 'queue' && subject) {
            const mine = await db.maybe('SELECT state FROM robot_queue WHERE robot_id = $1 AND subject = $2', [robot.id, subject]);
            if (mine) {
                const q = await queueState(robot.id, subject);
                const where = q && q.position > 0 ? ` You are #${q.position} in line.` : '';
                return { ok: false, code: 'bot.not_your_turn', reason: `It is not your turn yet.${where}`, robot, role: 'queue' };
            }
            return { ok: false, code: 'bot.not_an_operator', reason: 'Open the robot\'s panel to join the line and take a turn.', robot };
        }
        if (!subject) {
            const what = robot.access_policy === 'queue' ? 'take a turn driving this robot'
                : robot.access_policy === 'crowd' ? 'steer this robot with the crowd' : 'drive this robot';
            return { ok: false, code: 'bot.sign_in', reason: `Sign in to ${what}.`, robot };
        }
        return { ok: false, code: 'bot.not_an_operator', reason: 'Only people the owner adds can drive this robot.', robot };
    }

    /**
     * Decide a command. Returns { ok:true, robot, profile, role, kind, value, deadlineMs } or
     * { ok:false, code, reason, robot?, role? }. `online` is the live socket state the hub knows.
     */
    async function prepare({ robotId, principal, kind, value = {}, online = false, requestedMs = null }) {
        const epoch = epochOf(robotId);   // before the first await: see epochs above
        const robot = await getRobot(robotId);
        if (!robot) return { ok: false, code: 'bot.robot_not_found', reason: 'no such robot' };
        const profileRow = await getProfile(db, robot.profile_id, robot.profile_version);
        const profile = profileRow ? profileRow.profile : null;
        if (!KINDS.has(kind)) return { ok: false, code: 'bot.unknown_command', reason: `unknown command kind ${kind}`, robot };
        if (noRobot(profile)) return { ok: false, code: 'bot.command_not_allowed', reason: 'This is a stage with no robot: it takes no commands. Its game takes your keys.', robot };
        if (!profileTakes(profile, kind)) return { ok: false, code: 'bot.command_not_allowed', reason: `this robot takes no ${kind} commands`, robot };
        const halt = kind === 'halt';

        // The crowd's one mixed command (server/crowd/session.js): the `crowd` role, on a crowd robot only, whatever the
        // principal's subject (the robot owner's, as the authority that turned crowd control on) would be as a member.
        const crowdMix = !!(principal && principal.kind === 'crowd');
        if (crowdMix && robot.access_policy !== 'crowd') return { ok: false, code: 'bot.not_crowd', reason: 'this robot is not driven by its crowd', robot };
        const subject = principal && principal.kind !== 'device' ? principal.subject : null;
        // A guest (a signed-out viewer of the robot's public panel, `gst_…`) drives only a queue robot whose owner lets
        // guests take turns, and only as the holder of a turn: never a member, never anything but the queue's kinds.
        if (principal && principal.kind === 'guest') {
            const own = json(robot.limits, {});
            if (robot.access_policy !== 'queue' || own.guest_turns !== true || !/^gst_[A-Za-z0-9_-]{8,40}$/.test(String(subject || ''))) {
                return { ok: false, code: 'bot.sign_in', reason: 'Sign in to take a turn driving this robot.', robot };
            }
        }
        const member = crowdMix || (principal && principal.kind === 'guest') ? null : await operatorStateOf(robotId, subject);
        let role = crowdMix ? 'crowd' : member ? member.role : null;
        if (!role && robot.access_policy === 'queue' && subject) {
            const turn = await currentTurn(robotId);
            if (turn && turn.subject === subject) role = 'queue';
        }
        const outUntil = crowdMix ? 0 : timedOutUntil(robotId, subject);
        if (outUntil) return { ok: false, code: 'bot.timed_out', reason: `You are timed out on this robot for ${Math.max(1, Math.ceil((outUntil - now()) / 60000))} more minute(s).`, robot, role };
        if (!role) return noRole(robot, subject);
        if (role === 'viewer') {
            if (robot.access_policy === 'queue') role = 'queue';
            else return { ok: false, code: 'bot.read_only', reason: 'Viewers watch this robot. The owner can make you an Operator.', robot, role };
        }
        // A switched-off Operator or Mod is refused before the command reaches the device, with a message the panel
        // shows; the owner is always on. This is read fresh on every command, so a toggle needs no reconnect.
        if (role !== 'owner' && member && member.enabled === false) {
            return { ok: false, code: 'bot.operator_off', reason: 'You are switched off on this robot. The owner or a Mod can switch you back on.', robot, role };
        }
        // Sole control: one authenticated subject's commands are admitted; the owner always overrides and a safety
        // command (halt) always passes. This is a gate rule, not a motion kind, so it never renews a drive lease. The
        // crowd's mix is never the sole subject: sole control given to anyone stops the crowd.
        if (!halt && role !== 'owner' && (subject || crowdMix)) {
            const policy = await operatorPolicy(robotId);
            if (policy.sole_subject && (crowdMix || policy.sole_subject !== subject)) {
                return { ok: false, code: 'bot.sole_control', reason: 'Sole control is on: only the person it was given to can send commands right now. The owner or a Mod can switch back to Everyone.', robot, role };
            }
        }
        if (kind === 'setting' && role !== 'owner' && role !== 'mod') {
            return { ok: false, code: 'bot.command_not_allowed', reason: 'Only the owner and Mods change the robot\'s settings.', robot, role };
        }
        const allow = allowedFor(robot, role, profile);
        if (!allow.includes(kind)) return { ok: false, code: 'bot.command_not_allowed', reason: `${kind} is not allowed for ${role}`, robot, role };
        if (!online) return { ok: false, code: 'bot.device_offline', reason: 'The robot is offline. Nothing you press waits for it: it moves only while it is connected.', robot, role };

        let eff = effectiveLimits(robot, profile);
        // A turn's top speed (the owner's Taking turns card): a fraction of the robot's own limits for whoever holds a
        // turn, and for a guest the guest's (else the turn's). The robot's own stage or ceiling still applies after it.
        if (role === 'queue') {
            const own = json(robot.limits, {});
            const guest = principal && principal.kind === 'guest';
            const cap = Number(guest && own.guest_speed > 0 ? own.guest_speed : own.turn_speed);
            if (cap > 0 && cap < 1) eff = { ...eff, maxSpeed: eff.maxSpeed * cap, maxTurn: eff.maxTurn * cap };
        }
        const release = kind === 'button' && value && value.state === 'up';
        const activeKey = kind === 'button' && value && typeof value.name === 'string' ? `${robotId}|${subject}|${value.name}` : null;
        const repeatedHold = !!(activeKey && value.state === 'down' && activeButtons.get(activeKey) > now());
        const cooled = eff.cooldownMs > 0 && role !== 'owner' && !halt && !release && !repeatedHold;
        if (cooled) {
            const last = lastCommandAt.get(`${robotId}|${subject}|${kind}`);
            if (last && now() - last < eff.cooldownMs) {
                return { ok: false, code: 'bot.cooldown', reason: `wait ${eff.cooldownMs} ms between ${kind} commands`, robot, role };
            }
        }
        const PAUSED = 'the owner has taken control: your turn is paused and keeps its time';
        if (role === 'queue') {
            // A halt needs the turn (a waiting person may not stop the driver) but spends none of its budget. Neither does
            // motion: a held stick resends every 150 ms, so counting it spent a 50-command budget in about 7 s (Maticus's
            // LOOI, 11-23). The turn's length bounds driving; the budget counts presses (buttons, clicks on the video).
            if (halt || release || repeatedHold || MOTION.has(kind)) {
                const turn = await currentTurn(robotId);
                if (!turn || turn.subject !== subject) return { ok: false, code: 'bot.not_your_turn', reason: 'it is not your turn', robot, role };
                if (turn.paused_at && turn.paused_by === 'robot') return { ok: false, code: 'bot.robot_not_ready', reason: `Your turn is paused and keeps its time: ${heldWords(robotId) || 'the robot is not ready'}.`, robot, role };
                if (turn.paused_at) return { ok: false, code: 'bot.owner_control', reason: PAUSED, robot, role };
            } else {
                const budget = await consumeTurn(robotId, subject);
                if (!budget.ok) {
                    const words = budget.code === 'bot.turn_budget' ? 'You have used this turn\'s presses. You can still drive until the turn ends.'
                        : budget.code === 'bot.owner_control' ? PAUSED
                            : budget.code === 'bot.robot_not_ready' ? `Your turn is paused and keeps its time: ${heldWords(robotId) || 'the robot is not ready'}.`
                                : 'It is not your turn yet.';
                    return { ok: false, code: budget.code, reason: words, robot, role };
                }
            }
        } else if ((role === 'owner' || role === 'mod' || role === 'operator') && robot.access_policy === 'queue' && subject) {
            // Owner takeover: the holder's turn pauses and the robot halts before this command goes (takeOver).
            await takeOver(robotId, subject, role);
        }
        // The panel action must never become a queue or viewer path, even if an old allow list named it.
        if (kind === 'headlight' && role !== 'owner' && role !== 'mod' && role !== 'operator') {
            return { ok: false, code: 'bot.command_not_allowed', reason: 'headlights are for the owner, Mods and operators', robot, role };
        }
        let built;
        try { built = buildValue(kind, value, eff, require('../look-range').narrow(profile, require('../look-range').of(robot))); } catch (e) { return { ok: false, code: e.code || 'bot.invalid_input', reason: e.detail || e.message, robot, role }; }
        if (kind === 'setting' && role !== 'owner') {
            const s = settingsOf(profile)[built.name];
            if (Array.isArray(s.owner_only) && Object.hasOwn(built, 'value') && s.owner_only.includes(built.value)) {
                return { ok: false, code: 'bot.owner_only', reason: `Only the owner can set ${String(s.label || built.name).toLowerCase()} to ${built.value}.`, robot, role };
            }
        }
        const specificMs = kind === 'button' ? profile.commands.button.names[built.name].cooldown_ms || 0
            : kind === 'point' ? profile.commands.point.cooldown_ms || 0 : 0;
        const specificKey = kind === 'button' ? `button:${built.name}` : 'point';
        if (specificMs > 0 && !release && !repeatedHold) {
            const last = lastCommandAt.get(`${robotId}|${subject}|${specificKey}`);
            if (last && now() - last < specificMs) return { ok: false, code: 'bot.cooldown', reason: `wait ${specificMs} ms between ${specificKey} commands`, robot, role };
        }
        if (cooled) markCooldown(robotId, subject, kind);
        if (specificMs > 0 && !release && !repeatedHold) markCooldown(robotId, subject, specificKey);
        const at = now();
        if (kind === 'headlight' && !spendHeadlight(robotId, at)) {
            return { ok: false, code: 'bot.headlight_busy', reason: 'busy', robot, role };
        }
        // A headlight is minted with its own numbers, not the profile's motion cap: a 300 ms original lifetime and a
        // 250 ms deadline. The Node maps the original expiry onto its shared clock and keeps 200 ms of it on receipt.
        const deadlineMs = kind === 'headlight' ? at + 250
            : (MOTION.has(kind) || (kind === 'button' && built.state === 'down'))
                ? at + clampNum(requestedMs != null ? requestedMs : eff.maxCommandMs, 1, eff.maxCommandMs, eff.maxCommandMs)
                : null;
        const expiresAtMs = kind === 'headlight' ? at + 300 : null;
        const issuedAtMs = kind === 'headlight' ? at : null;
        if (activeKey && built.state === 'down') activeButtons.set(activeKey, deadlineMs);
        if (activeKey && built.state === 'up') activeButtons.delete(activeKey);
        if (activeButtons.size > 4096) activeButtons.delete(activeButtons.keys().next().value);
        return { ok: true, robot, profile, role, kind, value: built, deadlineMs, expiresAtMs, issuedAtMs, limits: eff, epoch };
    }

    return {
        db, now, config, log, outbox, link,
        present: { robot: presentRobot, device: presentDevice, video: presentVideo },
        robots: { create: createRobot, list: listRobots, get: getRobot, update: updateRobot, commission: commissionRobot, uncommission: uncommissionRobot,
            setEmbedPublic, setListed, listListed, setAgentControl, remove: removeRobot,
            localProfile, saveLocalProfile, useCatalogueProfile },
        members: { roleOf, add: addOperator, remove: removeOperator, list: listOperators },
        moderation: { timeOut, until: timedOutUntil, list: timeoutsOf, MINUTES: TIMEOUT_MINUTES },
        operators: { stateOf: operatorStateOf, policy: operatorPolicy, list: listRoster, act: actOperator,
            audit: auditOperator, auditList: listOperatorAudit, setSole, roles: OPERATOR_ROLES },
        pairing: { create: createPairingCode, redeem, prune: prunePairingCodes, installerCommand, driverForProfile, whipUrl, onPaired },
        devices: { byCredential, bindNode, issuePublishKey, revokeVideo, updateDeclared, setSpecs, setFleet, revokeNode, ensureServerDevice, get: getDevice, listForRobot: listDevicesForRobot, rotate: rotateDevice, revoke: revokeDevice, revokeByNode, touchSeen, setOnline, ownerOf, onChange,
            recordFirstRun, firstRunOf, firstRunFunnel },
        machines: { setOfficial, listSharedNodes, mint: mintMachine, mintRental, list: listMachines, workerRef, setAgentComputer, setAiModels, setWatchProbe, setVoice, setSharedDesks, setSharedDesktops, setSharedJobs, setNetworkFor, listSharedDesks,
            setRoles: setMachineRoles, rename: renameMachine, runningJobs, recentJobs, reportStatus: reportMachineStatus,
            screen: { key: screenKey, liveKey: liveScreenKey, live: screenLive, end: screenEnd, archive: screenArchive } },
        phone: { mint: mintPhone, ref: phoneRef },
        deskLeases,
        streaming: { get: streaming, set: setStreaming },
        video: { live: liveVideo },
        queue: { join: joinQueue, leave: leaveQueue, state: queueState, currentTurn, consume: consumeTurn, sweep: sweepQueues, onHandoff, onResume, epoch: epochOf, giveBack, hold: holdQueue, heldOf: (id) => robotHeld.get(id) || null, onTurnStart, dropGuests, OWNER_IDLE_MS },
        audit: { record: auditCommand, list: listAudit, listPage: listAuditPage, prune: pruneAudit },
        control: { prepare, allowedFor, effectiveLimits, deviceLimits, roleCaps, buildValue, DEFAULT_ALLOW, KINDS, crowdConfig },
    };
}

module.exports = { createDomain, DEFAULT_ALLOW, DRIVER_BY_PROFILE, driverForProfile, KINDS, normaliseCode, formatCode, newCode, isCodeShape, noteToHz };
