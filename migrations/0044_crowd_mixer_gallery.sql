-- phase: expand
-- Crowd mixers on OpenVibe.Design's gallery (plan §H2 stage 3): the listing a mixer was shared as (cleared when its code
-- changes, so sharing again shares the new code), and the listing a mixer was copied from ("Use on your robot"), which
-- a share names as the original it remixes. Older releases ignore both.
ALTER TABLE crowd_mixers ADD COLUMN IF NOT EXISTS gallery_listing_id text;
ALTER TABLE crowd_mixers ADD COLUMN IF NOT EXISTS remix_of text;
