-- Harden the paid/free shared checkout function without changing its
-- ticket/order creation implementation.
--
-- The previous implementation is retained as a private internal function.
-- All callers now pass through a SECURITY DEFINER validator that checks the
-- event, ticket ownership, quantities, per-order limits, sale windows,
-- inventory, promo eligibility, and exact verified payment amount.

ALTER FUNCTION public.process_checkout(
  uuid, uuid, text, text, text, jsonb, integer, text,
  uuid, boolean, text, text, text, text, uuid, jsonb
) RENAME TO process_checkout_unchecked;

REVOKE ALL ON FUNCTION public.process_checkout_unchecked(
  uuid, uuid, text, text, text, jsonb, integer, text,
  uuid, boolean, text, text, text, text, uuid, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.process_checkout(
  p_event_id uuid,
  p_user_id uuid,
  p_buyer_name text,
  p_buyer_email text,
  p_buyer_phone text,
  p_tickets jsonb,
  p_amount_paid integer,
  p_payment_reference text,
  p_promo_code_id uuid DEFAULT NULL,
  p_is_gift boolean DEFAULT false,
  p_recipient_name text DEFAULT NULL,
  p_recipient_email text DEFAULT NULL,
  p_gift_message text DEFAULT NULL,
  p_access_code text DEFAULT NULL,
  p_promoter_link_id uuid DEFAULT NULL,
  p_checkout_answers jsonb DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_event public.events%ROWTYPE;
  v_ticket_type public.ticket_types%ROWTYPE;
  v_item jsonb;
  v_item_count integer;
  v_distinct_count integer;
  v_locked_count integer := 0;
  v_count integer;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_total numeric := 0;
  v_promo public.promo_codes%ROWTYPE;
BEGIN
  IF p_event_id IS NULL THEN
    RAISE EXCEPTION 'Event is required';
  END IF;

  IF p_tickets IS NULL
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) = 0 THEN
    RAISE EXCEPTION 'Select at least one ticket';
  END IF;

  SELECT *
  INTO v_event
  FROM public.events
  WHERE id = p_event_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Event not found';
  END IF;

  IF v_event.status <> 'published' OR v_event.admin_cancelled THEN
    RAISE EXCEPTION 'This event is not available for ticket purchases';
  END IF;

  IF v_event.end_datetime < now() THEN
    RAISE EXCEPTION 'This event has ended. Tickets are no longer available for purchase.';
  END IF;

  -- Reject malformed quantities and duplicate ticket-type entries. The
  -- storefront submits one line per ticket type; duplicates are unnecessary
  -- and can otherwise bypass per-line limits.
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_tickets)
  LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'ticketTypeId') <> 'string'
       OR jsonb_typeof(v_item->'count') <> 'number'
       OR coalesce(v_item->>'count', '') !~ '^[1-9][0-9]*$' THEN
      RAISE EXCEPTION 'Invalid ticket selection. Quantities must be positive whole numbers.';
    END IF;

    BEGIN
      PERFORM (v_item->>'ticketTypeId')::uuid;
      PERFORM (v_item->>'count')::integer;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Invalid ticket selection';
    END;
  END LOOP;

  SELECT count(*), count(DISTINCT (value->>'ticketTypeId')::uuid)
  INTO v_item_count, v_distinct_count
  FROM jsonb_array_elements(p_tickets);

  IF v_item_count <> v_distinct_count THEN
    RAISE EXCEPTION 'A ticket type can only appear once per order';
  END IF;

  -- Lock inventory rows in a stable order so simultaneous checkouts cannot
  -- both sell the same remaining tickets.
  FOR v_ticket_type IN
    SELECT tt.*
    FROM public.ticket_types AS tt
    WHERE tt.id IN (
      SELECT (value->>'ticketTypeId')::uuid
      FROM jsonb_array_elements(p_tickets)
    )
    ORDER BY tt.id
    FOR UPDATE
  LOOP
    v_locked_count := v_locked_count + 1;

    SELECT (value->>'count')::integer
    INTO v_count
    FROM jsonb_array_elements(p_tickets)
    WHERE (value->>'ticketTypeId')::uuid = v_ticket_type.id;

    IF v_ticket_type.event_id <> p_event_id THEN
      RAISE EXCEPTION 'A selected ticket type does not belong to this event';
    END IF;

    IF v_count > v_ticket_type.max_per_order THEN
      RAISE EXCEPTION 'You can purchase at most % of this ticket per order',
        v_ticket_type.max_per_order;
    END IF;

    IF v_ticket_type.quantity_available - v_ticket_type.quantity_sold < v_count THEN
      RAISE EXCEPTION 'Not enough tickets available for %', v_ticket_type.name;
    END IF;

    IF v_ticket_type.sales_start_at IS NOT NULL
       AND v_ticket_type.sales_start_at > now() THEN
      RAISE EXCEPTION 'Ticket sales have not started for %', v_ticket_type.name;
    END IF;

    IF v_ticket_type.sales_end_at IS NOT NULL
       AND v_ticket_type.sales_end_at <= now() THEN
      RAISE EXCEPTION 'Ticket sales have ended for %', v_ticket_type.name;
    END IF;

    IF v_ticket_type.price_kobo < 0 THEN
      RAISE EXCEPTION 'Invalid ticket price';
    END IF;

    v_subtotal := v_subtotal + (v_ticket_type.price_kobo::numeric * v_count);
  END LOOP;

  IF v_locked_count <> v_item_count THEN
    RAISE EXCEPTION 'One or more selected ticket types could not be found';
  END IF;

  IF v_subtotal > 2147483647 THEN
    RAISE EXCEPTION 'Order total is too large';
  END IF;

  IF p_promo_code_id IS NOT NULL THEN
    SELECT *
    INTO v_promo
    FROM public.promo_codes
    WHERE id = p_promo_code_id
      AND event_id = p_event_id
      AND active = true
      AND (expires_at IS NULL OR expires_at > now())
      AND (max_uses IS NULL OR times_used < max_uses);

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Promo code is invalid, expired, or fully claimed.';
    END IF;

    IF v_promo.discount_type = 'percent' THEN
      v_discount := floor((v_subtotal * v_promo.discount_value) / 100);
    ELSE
      v_discount := v_promo.discount_value;
    END IF;

    v_discount := least(v_subtotal, greatest(0, v_discount));
  END IF;

  v_total := v_subtotal - v_discount;

  -- process_checkout receives Paystack's verified amount in kobo. An exact
  -- comparison prevents both underpayment and amount tampering/overpayment.
  IF p_amount_paid IS NULL OR p_amount_paid::numeric <> v_total THEN
    RAISE EXCEPTION 'Payment mismatch: expected %, got %', v_total, p_amount_paid;
  END IF;

  RETURN public.process_checkout_unchecked(
    p_event_id,
    p_user_id,
    p_buyer_name,
    p_buyer_email,
    p_buyer_phone,
    p_tickets,
    p_amount_paid,
    p_payment_reference,
    p_promo_code_id,
    p_is_gift,
    p_recipient_name,
    p_recipient_email,
    p_gift_message,
    p_access_code,
    p_promoter_link_id,
    p_checkout_answers
  );
END;
$$;

-- The browser must not call this function directly. The trusted Edge Function
-- uses service_role. process_free_checkout remains usable because it is
-- SECURITY DEFINER and calls the wrapper as its owner.
REVOKE ALL ON FUNCTION public.process_checkout(
  uuid, uuid, text, text, text, jsonb, integer, text,
  uuid, boolean, text, text, text, text, uuid, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_checkout(
  uuid, uuid, text, text, text, jsonb, integer, text,
  uuid, boolean, text, text, text, text, uuid, jsonb
) TO service_role;

DO $$
DECLARE
  v_public_function regprocedure := to_regprocedure(
    'public.process_checkout(uuid,uuid,text,text,text,jsonb,integer,text,uuid,boolean,text,text,text,text,uuid,jsonb)'
  );
  v_internal_function regprocedure := to_regprocedure(
    'public.process_checkout_unchecked(uuid,uuid,text,text,text,jsonb,integer,text,uuid,boolean,text,text,text,text,uuid,jsonb)'
  );
BEGIN
  IF v_public_function IS NULL OR v_internal_function IS NULL THEN
    RAISE EXCEPTION 'Checkout functions were not created as expected';
  END IF;

  IF has_function_privilege('anon', v_public_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_public_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Direct browser execution of paid checkout must be disabled';
  END IF;

  IF NOT has_function_privilege('service_role', v_public_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must be able to execute the checkout wrapper';
  END IF;

  IF has_function_privilege('anon', v_internal_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_internal_function, 'EXECUTE')
     OR has_function_privilege('service_role', v_internal_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'The unchecked internal checkout function must not be executable by API roles';
  END IF;
END;
$$;
