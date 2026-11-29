-- Keep paid ticket fulfilment behind the trusted payment-verification Edge Function.
--
-- process_checkout accepts p_amount_paid as an argument. It must never be
-- callable directly by browser/anonymous clients, because those callers could
-- fabricate that value and create paid orders without a verified Paystack
-- transaction.
--
-- initialize-payment / verify-payment use the service role. The
-- process_free_checkout wrapper is SECURITY DEFINER and can still call this
-- function as its owner after the client grants are removed.

REVOKE EXECUTE ON FUNCTION public.process_checkout(
  uuid,
  uuid,
  text,
  text,
  text,
  jsonb,
  integer,
  text,
  uuid,
  boolean,
  text,
  text,
  text,
  text,
  uuid,
  jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_checkout(
  uuid,
  uuid,
  text,
  text,
  text,
  jsonb,
  integer,
  text,
  uuid,
  boolean,
  text,
  text,
  text,
  text,
  uuid,
  jsonb
) TO service_role;

-- Fail the migration if the intended privilege boundary is not in place.
DO $$
DECLARE
  v_function regprocedure := to_regprocedure(
    'public.process_checkout(uuid,uuid,text,text,text,jsonb,integer,text,uuid,boolean,text,text,text,text,uuid,jsonb)'
  );
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Expected process_checkout(uuid, ...) function was not found';
  END IF;

  IF has_function_privilege('anon', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'anon must not be able to execute process_checkout';
  END IF;

  IF has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated must not be able to execute process_checkout';
  END IF;

  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must be able to execute process_checkout';
  END IF;
END;
$$;
