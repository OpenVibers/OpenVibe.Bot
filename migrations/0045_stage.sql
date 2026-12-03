-- phase: expand
-- The stage (design ~/openvibe/research-2026-12-03/stage.md; the owner, 12-03: "anyone can add elements … images, buttons,
-- UI, numbers, stats, metrics, interactable objects … through openvibe.bot, compatible with openvibe.live"; Maticus's
-- Shrimp Quest): what a robot's owner puts on their stream, drawn over the video on Live and in Bot's panel.
--   stage_elements  each element: its kind (game, text, stat, meter, image, button), props, placement, who sees it; a
--                   game's code is its own (server/stage/games.js runs it in QuickJS)
--   stage_assets    pictures the owner uploaded (PNG, WebP, GIF), by their sha256; served at /stage-assets/<id>.<ext>
--   stage_saves     a signed-in player's kept progress in one game (4 KB at most)
--   stage_worlds    a game's world as it was at its last snapshot, so a restart carries on
CREATE TABLE IF NOT EXISTS stage_elements (
    id          text PRIMARY KEY,
    robot_id    text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    kind        text NOT NULL,
    name        text NOT NULL,
    props       jsonb NOT NULL DEFAULT '{}'::jsonb,
    place       jsonb NOT NULL DEFAULT '{}'::jsonb,
    visible     text NOT NULL DEFAULT 'everyone',
    enabled     boolean NOT NULL DEFAULT true,
    code        text,
    revision    integer NOT NULL DEFAULT 1,
    created_by  text,
    created_at  timestamptz NOT NULL,
    updated_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS stage_elements_robot ON stage_elements (robot_id, created_at);

CREATE TABLE IF NOT EXISTS stage_assets (
    robot_id    text NOT NULL REFERENCES robots(id) ON DELETE CASCADE,
    id          text NOT NULL,
    name        text NOT NULL,
    mime        text NOT NULL,
    bytes       bytea NOT NULL,
    width       integer NOT NULL,
    height      integer NOT NULL,
    size        integer NOT NULL,
    created_by  text,
    created_at  timestamptz NOT NULL,
    PRIMARY KEY (robot_id, id)
);
CREATE INDEX IF NOT EXISTS stage_assets_id ON stage_assets (id);

CREATE TABLE IF NOT EXISTS stage_saves (
    element_id  text NOT NULL REFERENCES stage_elements(id) ON DELETE CASCADE,
    subject     text NOT NULL,
    data        jsonb NOT NULL,
    updated_at  timestamptz NOT NULL,
    PRIMARY KEY (element_id, subject)
);
CREATE INDEX IF NOT EXISTS stage_saves_subject ON stage_saves (subject);

CREATE TABLE IF NOT EXISTS stage_worlds (
    element_id  text PRIMARY KEY REFERENCES stage_elements(id) ON DELETE CASCADE,
    revision    integer NOT NULL,
    world       jsonb NOT NULL,
    saved_at    timestamptz NOT NULL
);
