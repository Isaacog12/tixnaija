-- A trigger function is not an API endpoint. Remove direct execution
-- permissions while preserving any trigger invocation.
REVOKE ALL ON FUNCTION public.trigger_waitlist_notification()
  FROM PUBLIC, anon, authenticated, service_role;

DO $verify$
BEGIN
  IF has_function_privilege('anon', 'public.trigger_waitlist_notification()'::regprocedure, 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.trigger_waitlist_notification()'::regprocedure, 'EXECUTE')
     OR has_function_privilege('service_role', 'public.trigger_waitlist_notification()'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'Waitlist trigger function must not be directly executable through API roles';
  END IF;
END;
$verify$;
