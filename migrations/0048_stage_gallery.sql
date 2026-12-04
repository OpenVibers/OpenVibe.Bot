-- phase: expand
-- Stage games on OpenVibe.Design's gallery (the stage plan's "a gallery: install and remix"): a game element remembers
-- the listing it was shared as (cleared when its code changes, so sharing again shares the new code) and the listing
-- it was taken from (a share names it as the original it remixes). stage_gallery_files keeps the pictures and sounds
-- of every shared game by their sha256, so a copy taken later still gets them after the sharer deleted theirs, and a
-- listing's recording draws its sprite sheets. Older releases ignore all three.
ALTER TABLE stage_elements ADD COLUMN IF NOT EXISTS gallery_listing_id text;
ALTER TABLE stage_elements ADD COLUMN IF NOT EXISTS remix_of text;
CREATE TABLE IF NOT EXISTS stage_gallery_files (
    id          text PRIMARY KEY,
    mime        text NOT NULL,
    bytes       bytea NOT NULL,
    width       integer NOT NULL,
    height      integer NOT NULL,
    size        integer NOT NULL,
    created_at  timestamptz NOT NULL
);
