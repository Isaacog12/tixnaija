-- Enforce the current Organizer Policy version on every new application.
-- Acceptance timestamps are set by the database, not trusted from the browser.
-- Existing acceptance records cannot be rewritten after submission.

CREATE OR REPLACE FUNCTION public.require_organizer_policy_acceptance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.policy_version IS DISTINCT FROM '2026-11-29' THEN
      RAISE EXCEPTION 'You must accept the current TixNaija Organizer Policy before applying';
    END IF;

    NEW.policy_accepted_at := now();
    NEW.policy_version := '2026-11-29';
    RETURN NEW;
  END IF;

  IF NEW.policy_accepted_at IS DISTINCT FROM OLD.policy_accepted_at
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version THEN
    RAISE EXCEPTION 'Organizer policy acceptance records cannot be changed';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS organizer_applications_require_policy_acceptance
  ON public.organizer_applications;

CREATE TRIGGER organizer_applications_require_policy_acceptance
BEFORE INSERT OR UPDATE ON public.organizer_applications
FOR EACH ROW
EXECUTE FUNCTION public.require_organizer_policy_acceptance();

COMMENT ON FUNCTION public.require_organizer_policy_acceptance() IS
  'Requires the current Organizer Policy version on insert, stamps acceptance server-side, and makes acceptance immutable.';
