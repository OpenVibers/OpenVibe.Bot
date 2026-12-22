-- phase: expand
-- A job's long text arguments leave its row once the job has surely ended. Until 2026-12-22 every row kept them for good: a
-- caption job carries 10 s of a stream's sound (~420 KB), 60,000 of them a week, 54 GB in this table and people's voices
-- with no end date. Each text over 4096 bytes is taken out of job.args, and args_ended keeps its SHA-256 and size under its
-- name ({ "<arg>": { "sha256", "bytes" } }). That record is typed: it says the argument was text, so a repeat of the same
-- request is compared on it and a JSON object that merely looks like it is a different request (server/jobs/ended-args.js,
-- the same limit). Rows that ended before this are not touched here.
--
-- Surely ended, and only then:
--   exit_reason set           the Link's job_exit, its own last word; also when it changes no state (a cancelled job's
--                             cancelled exit)
--   args_ended set            the Link refused it (a nack; server/jobs/store.js markRefused { nacked } sets '{}')
--   ended, never sent         a cancel or refusal while no job frame can have gone out: sent_at unset and no send
--                             unsettled (sends_unsettled = 0), so it can never run
-- Not a cancel or Bot's own refusal of a job that was, or may have been, sent: the Link may hold it and start it
-- (job_started → running). A later nack still ends it (markRefused { nacked } on a row Bot already refused).
--
-- sends_unsettled counts the job frames whose send began and whose outcome is not recorded yet. server/jobs/dispatch.js
-- sendQueued commits +1 before the frame can go out, then, under the row's lock, sends or not and records it with -1 (and
-- sent_at when it went out) in one transaction. A send that raised, or whose record rolled back, leaves the count up: the
-- frame may be at the Link, so a cancel still asks it to stop and the text stays until the Link's own end. Rows from
-- before this column have it NULL, unknown, and never take the never-sent branch; new rows start at 0.
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS args_ended jsonb;
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS sends_unsettled integer;
ALTER TABLE run_jobs ALTER COLUMN sends_unsettled SET DEFAULT 0;

CREATE FUNCTION run_job_ended() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gone jsonb;
BEGIN
    SELECT jsonb_object_agg(a.k, jsonb_build_object(
            'sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'), 'bytes', octet_length(a.v #>> '{}')))
        INTO gone
        FROM jsonb_each(NEW.job->'args') AS a(k, v)
        WHERE jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > 4096;
    IF gone IS NOT NULL THEN
        NEW.job := jsonb_set(NEW.job, '{args}', (NEW.job->'args') - ARRAY(SELECT jsonb_object_keys(gone)));
        NEW.args_ended := COALESCE(NEW.args_ended, '{}'::jsonb) || gone;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER run_job_ended BEFORE UPDATE ON run_jobs FOR EACH ROW
    WHEN (jsonb_typeof(NEW.job->'args') = 'object' AND (NEW.exit_reason IS NOT NULL OR NEW.args_ended IS NOT NULL
        OR (NEW.sent_at IS NULL AND NEW.sends_unsettled = 0 AND NEW.state IN ('succeeded', 'failed', 'cancelled', 'expired'))))
    EXECUTE FUNCTION run_job_ended();
