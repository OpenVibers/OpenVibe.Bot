-- phase: expand
-- The stage, stage 5 (design ~/openvibe/research-2026-12-03/stage.md): what an element keeps between viewers and restarts
-- (a poll's votes: who chose what, one vote a person or guest; whether it is closed). Small: 64 KB at most an element.
CREATE TABLE IF NOT EXISTS stage_element_state (
    element_id  text PRIMARY KEY REFERENCES stage_elements(id) ON DELETE CASCADE,
    state       jsonb NOT NULL,
    updated_at  timestamptz NOT NULL
);
