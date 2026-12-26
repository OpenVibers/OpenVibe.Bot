-- phase: expand
-- Who holds a desk now (server/machine-screen.js, plan item 22, OpenVibe Link #293): a person pressed Take over on the
-- desk's live screen and the machine answered held. Kept here, not in the process, so a restarted Bot still says so
-- while the machine goes on refusing the agent's browser steps there. A row ends with Give back, a new or stopped
-- screen, or at expires_at: no live screen runs longer than 30 minutes, and the machine gives the desk back with it.
-- The previous release never writes or reads it.
CREATE TABLE IF NOT EXISTS machine_desk_holds (
    device_id  text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    desk       text NOT NULL,                       -- private or desk-<name>, never main
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (device_id, desk)
);
CREATE INDEX IF NOT EXISTS machine_desk_holds_expires_idx ON machine_desk_holds (expires_at);
