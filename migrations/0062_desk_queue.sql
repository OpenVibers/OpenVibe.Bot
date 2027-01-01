-- phase: expand
-- A fair queue for the desks of an official machine that lends them only through an OpenVibe exit
-- (server/api/desk-leases.js): one place per person per machine, kept while Run asks again within two minutes.
-- A new table; no row is rewritten, so nothing needs a second phase.
CREATE TABLE IF NOT EXISTS desk_queue (
    device_id      text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    owner_subject  text NOT NULL,                       -- user:usr_…, the person waiting
    session_id     text NOT NULL,                       -- the session that asked last
    joined_at      timestamptz NOT NULL,
    seen_at        timestamptz NOT NULL,
    PRIMARY KEY (device_id, owner_subject)
);
