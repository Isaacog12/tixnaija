-- Organizer policy acceptance is mandatory and immutable after submission.
ALTER TABLE public.organizer_applications
  ADD COLUMN IF NOT EXISTS policy_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS policy_version text;

CREATE OR REPLACE FUNCTION public.require_organizer_policy_acceptance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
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
$function$;

DROP TRIGGER IF EXISTS organizer_applications_require_policy_acceptance
  ON public.organizer_applications;
CREATE TRIGGER organizer_applications_require_policy_acceptance
BEFORE INSERT OR UPDATE ON public.organizer_applications
FOR EACH ROW EXECUTE FUNCTION public.require_organizer_policy_acceptance();

COMMENT ON COLUMN public.organizer_applications.policy_accepted_at IS
  'Database timestamp when the applicant accepted the organizer policy.';
COMMENT ON COLUMN public.organizer_applications.policy_version IS
  'Exact version identifier of the organizer policy accepted by the applicant.';

REVOKE ALL ON FUNCTION public.set_organizer_status(boolean)
  FROM PUBLIC, anon, authenticated, service_role;

DO $verify$
DECLARE
  v_function regprocedure := to_regprocedure('public.set_organizer_status(boolean)');
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Expected legacy organizer RPC was not found';
  END IF;
  IF has_function_privilege('anon', v_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_function, 'EXECUTE')
     OR has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Legacy organizer role escalation RPC is still executable';
  END IF;
END;
$verify$;
