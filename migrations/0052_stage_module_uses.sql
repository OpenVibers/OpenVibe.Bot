-- phase: expand
-- Stage module uses index (Task J, 12-16): stage_module_uses keeps which saved games use which @owner/name module
-- (any version), one row per game and module, so the modules browser's used_by count does not read every game's
-- modules list on each call. Kept current by the stage store whenever a game is saved (created, changed, copied);
-- rows go with the element (ON DELETE CASCADE). Backfilled here from stage_elements.modules.
CREATE TABLE IF NOT EXISTS stage_module_uses (
    owner_username text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL,
    element_id text NOT NULL REFERENCES stage_elements(id) ON DELETE CASCADE,
    PRIMARY KEY (owner_username, name, element_id)
);
CREATE INDEX IF NOT EXISTS stage_module_uses_element ON stage_module_uses(element_id);
INSERT INTO stage_module_uses (owner_username, name, element_id)
SELECT DISTINCT
    lower(split_part(ltrim(m.ref, '@'), '/', 1)),
    lower(split_part(split_part(ltrim(m.ref, '@'), '/', 2), '@', 1)),
    e.id
FROM stage_elements e
CROSS JOIN LATERAL jsonb_array_elements_text(e.modules) AS m(ref)
WHERE e.kind = 'game'
  AND m.ref ~ '^@[^/]+/[^/@]+@[1-9][0-9]*$'
ON CONFLICT (owner_username, name, element_id) DO NOTHING;
