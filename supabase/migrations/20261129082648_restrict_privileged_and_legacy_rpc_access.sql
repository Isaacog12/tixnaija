-- Restrict privileged SECURITY DEFINER functions to authenticated admins,
-- prevent anonymous calls to signed-in operations, and disable the obsolete
-- guest-ticket RPC that accepts only an order UUID and email.

DO $block$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        p.proname LIKE 'admin\_%' ESCAPE '\'
        OR p.proname IN ('approve_organizer_application', 'reject_organizer_application')
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f.oid::regprocedure);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.oid::regprocedure);
  END LOOP;
END;
$block$;

DO $block$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT DISTINCT p.oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_trigger t ON t.tgfoid = p.oid
    WHERE n.nspname = 'public'
      AND NOT t.tgisinternal
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role',
      f.oid::regprocedure
    );
  END LOOP;
END;
$block$;

REVOKE EXECUTE ON FUNCTION public.cancel_ticket(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_ticket(uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.claim_guest_messages() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_guest_messages() TO authenticated;

REVOKE EXECUTE ON FUNCTION public.create_event_series(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_event_series(text, text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.transfer_ticket(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_ticket(text, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.get_guest_tickets(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.check_user_notification_pref(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_user_notification_pref(text, text)
  TO service_role;

DO $verify$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid, p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        p.proname LIKE 'admin\_%' ESCAPE '\'
        OR p.proname IN (
          'approve_organizer_application',
          'reject_organizer_application',
          'cancel_ticket',
          'claim_guest_messages',
          'create_event_series',
          'transfer_ticket'
        )
      )
  LOOP
    IF has_function_privilege('anon', f.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Anonymous execution remains enabled for %', f.proname;
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'public.get_guest_tickets(uuid,text)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.get_guest_tickets(uuid,text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'Legacy email-only guest ticket lookup remains executable';
  END IF;
END;
$verify$;
