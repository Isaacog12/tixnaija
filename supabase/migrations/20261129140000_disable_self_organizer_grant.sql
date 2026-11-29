-- Disable the legacy self-service organizer RPC.
--
-- The original set_organizer_status(true) function was SECURITY DEFINER and
-- granted the caller the organizer role without checking an approved
-- organizer application. Organizer privileges must only be granted by the
-- admin-only approve_organizer_application() workflow.

REVOKE ALL ON FUNCTION public.set_organizer_status(boolean)
  FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  v_function regprocedure := to_regprocedure('public.set_organizer_status(boolean)');
BEGIN
  IF v_function IS NOT NULL
     AND (
       has_function_privilege('anon', v_function, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function, 'EXECUTE')
       OR has_function_privilege('service_role', v_function, 'EXECUTE')
     ) THEN
    RAISE EXCEPTION 'Legacy self-service organizer grant is still executable';
  END IF;
END;
$$;
