-- phase: expand
-- The stage on tape (server/stage/tape.js): while a game runs, what every viewer saw, a few frames a second, gzipped
-- in one-minute pieces, so a recording of the stream plays the game back over its video (OpenVibe.Video frames
-- /stage/tape/<robot>). Pieces go after 30 days. Older releases ignore the table.
CREATE TABLE IF NOT EXISTS stage_tape (
    robot_id    text NOT NULL,
    started_at  timestamptz NOT NULL,
    ended_at    timestamptz NOT NULL,
    element_id  text NOT NULL,
    frames      integer NOT NULL,
    size        integer NOT NULL,
    body        bytea NOT NULL,
    PRIMARY KEY (robot_id, started_at)
);
CREATE INDEX IF NOT EXISTS stage_tape_ended ON stage_tape (ended_at);
