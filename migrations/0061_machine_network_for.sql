-- phase: expand
-- Whose jobs may use a machine's internet connection, its owner's choice (server/machine-network.js): 'owner' (only the
-- owner's own jobs get a network there) or 'everyone' (a data-centre machine). NULL is the default the code reads:
-- 'owner', or 'everyone' for a rented machine. No row is rewritten, so nothing needs a second phase.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS network_for text CHECK (network_for IN ('owner', 'everyone'));
