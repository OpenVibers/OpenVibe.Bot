-- phase: contract
-- after: 0036
-- The panel's latched stop is gone (Bot #416/#417, deployed 2026-11-12 11:31 UTC; the owner: no E-STOP, Stop is a plain
-- optional command). Nothing has read or written these three columns since; on 2026-11-30 none of the 7 robots was
-- latched. 0036 was applied before that release (2026-11-12 08:45 UTC), so the window has long passed and this runs at
-- the next boot. The device wire keeps its own words (the estop op, estop_state and estop_latched in status frames):
-- Maticus's tray speaks them, and they are not these columns.
ALTER TABLE robots
    DROP COLUMN IF EXISTS estop_latched,
    DROP COLUMN IF EXISTS estop_by,
    DROP COLUMN IF EXISTS estop_at;
