-- phase: expand
-- Official and community machines (the owner, 12-13: "official vs community system … only owner rank should be able
-- to mark a node official … make our current ones official"). A machine that serves other people is either OpenVibe's
-- own (official: placed as first-party, the default for everyone) or a community machine (placed only for people who
-- choose to use them). Only the owner rank sets the mark (PUT /api/v1/machines/:id/official); it replaces the old rule
-- that every shared machine of BOT_FIRST_PARTY_DESK_OWNERS was first-party. Who set it and when are kept.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS official boolean NOT NULL DEFAULT false;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS official_at timestamptz;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS official_by text;
-- OpenVibe's own shared machines today: ov-node-01 (the shared node at home) and ov-th-van-1 (the TierHive VPS in
-- Vancouver), both the owner's and both lending to other people.
UPDATE devices SET official = true, official_at = now(), official_by = 'migration:0050'
 WHERE id IN ('dev_01M78BBJ86HVWY7Y66DJ394GZC', 'dev_01M93V7TJFDGN66BNHEDJSB719') AND revoked_at IS NULL;
