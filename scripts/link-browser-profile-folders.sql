-- One snapshot of the latest declarations; no device or owner identifiers leave this query.
WITH links AS (
    SELECT capabilities #>> '{computer,browser,profile_folder}' AS folder
    FROM devices
    WHERE revoked_at IS NULL AND kind <> 'phone'
      AND (node_principal IS NOT NULL OR jsonb_typeof(capabilities -> 'computer') = 'object')
), counts AS (
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE folder = 'old')::int AS old,
           count(*) FILTER (WHERE folder = 'platform')::int AS platform,
           count(*) FILTER (WHERE folder = 'configured')::int AS configured
    FROM links
)
SELECT total, old, platform, configured, total - old - platform - configured AS unknown,
       round(100.0 * old / nullif(old + platform + configured, 0), 2)::float8 AS old_pct_of_reported
FROM counts;
