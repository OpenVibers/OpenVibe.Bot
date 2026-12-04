-- phase: expand
-- The stage, a game's code history (design ~/openvibe/research-2026-12-03/stage.md): the code each change replaced, the
-- last 20 a game, so the owner (or their agent) can see and restore an earlier version. Gone with the element.
CREATE TABLE IF NOT EXISTS stage_code_versions (
    element_id  text NOT NULL REFERENCES stage_elements(id) ON DELETE CASCADE,
    revision    integer NOT NULL,
    code        text NOT NULL,
    size        integer NOT NULL,
    saved_by    text,
    saved_at    timestamptz NOT NULL,
    PRIMARY KEY (element_id, revision)
);
