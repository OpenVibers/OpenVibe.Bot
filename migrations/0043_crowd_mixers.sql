-- phase: expand
-- People's own crowd mixers (plan §H2 stage 3): a robot's owner writes (or has an agent write) a small function that
-- turns the crowd's inputs into one drive proposal; server/crowd/custom.js runs it in QuickJS. Bot's shared rules (the
-- owner's and Mods' overrides, the viewer cap, the robot's ranges) and the robot's own safety still sit after it. A
-- mixer is used only after it passed a replay of this very code (replayed_at, replay) and only when the owner picks it
-- (robots.limits.crowd.style = 'custom', limits.crowd.mixer = its id). No person's input is kept here.
CREATE TABLE IF NOT EXISTS crowd_mixers (
    id          text PRIMARY KEY,
    robot_id    text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    name        text NOT NULL,
    description text NOT NULL DEFAULT '',
    source      text NOT NULL,
    created_by  text,
    replayed_at timestamptz,
    replay      jsonb,
    created_at  timestamptz NOT NULL,
    updated_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS crowd_mixers_robot ON crowd_mixers (robot_id, updated_at DESC);
