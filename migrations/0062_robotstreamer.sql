-- phase: expand
-- RobotStreamer buttons (server/robotstreamer): a robot's owner connects one of their RobotStreamer robots, and a press
-- on its page's buttons does what the owner mapped here. The token is sealed (AES-256-GCM, BOT_ROBOTSTREAMER_KEY) and
-- never shown again. No chat, no presser's name and no press is kept: the command audit has what reached the robot.
CREATE TABLE IF NOT EXISTS robotstreamer_links (
    robot_id      text PRIMARY KEY REFERENCES robots (id) ON DELETE CASCADE,
    token_sealed  text NOT NULL,                        -- v1.<iv>.<tag>.<body>, bound to the robot id
    rs_user       text NOT NULL,                        -- the owner's RobotStreamer user name, as they gave it
    rs_robot_id   text,                                 -- the RobotStreamer robot picked; null until one is
    rs_robot_name text NOT NULL DEFAULT '',
    rs_owner_id   text NOT NULL DEFAULT '',
    buttons       jsonb NOT NULL DEFAULT '{}',          -- RobotStreamer command → one step line (routines) or "key <word>"
    created_at    timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL
);
