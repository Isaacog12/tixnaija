-- Fix process_checkout to correctly extract attendee emails from the tickets payload instead of hardcoding to the buyer email.
CREATE OR REPLACE FUNCTION public.process_checkout(
  p_event_id uuid,
  p_user_id uuid,
  p_buyer_name text,
  p_buyer_email text,
  p_buyer_phone text,
  p_tickets jsonb,
  p_amount_paid integer,
  p_payment_reference text,
  p_promo_code_id uuid default null,
  p_is_gift boolean default false,
  p_recipient_name text default null,
  p_recipient_email text default null,
  p_gift_message text default null,
  p_access_code text default null,
  p_promoter_link_id uuid default null,
  p_checkout_answers jsonb default null
) returns uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_ticket_type record;
  v_item jsonb;
  v_count integer;
  v_ticket_type_id uuid;
  v_event record;
  v_ticket_ids uuid[] := array[]::uuid[];
  v_new_ticket_id uuid;
  v_order_item_id uuid;
  
  v_computed_subtotal integer := 0;
  v_computed_discount integer := 0;
  v_computed_total integer := 0;
  v_promo record;
  
  v_actual_recipient_email text;
  v_actual_recipient_name text;
  v_locked_ticket_type_count integer := 0;
BEGIN
  -- 1. Get event info
  SELECT * INTO v_event FROM public.events WHERE id = p_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Event not found';
  END IF;

  IF v_event.status <> 'published' OR v_event.admin_cancelled THEN
    RAISE EXCEPTION 'This event is not available for ticket purchases.';
  END IF;

  IF v_event.end_datetime < now() THEN
    RAISE EXCEPTION 'This event has ended. Tickets are no longer available for purchase.';
  END IF;

  -- 2. Validate ticket payload before touching inventory.
  IF p_tickets IS NULL
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) = 0 THEN
    RAISE EXCEPTION 'Select at least one ticket';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_tickets)
  LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'ticketTypeId') <> 'string'
       OR jsonb_typeof(v_item->'count') <> 'number'
       OR coalesce(v_item->>'count', '') !~ '^[1-9][0-9]*

  -- 3. Process promo code if provided
  IF p_promo_code_id is not null THEN
    UPDATE public.promo_codes
    SET times_used = times_used + 1
    WHERE id = p_promo_code_id
      AND event_id = p_event_id
      AND active = true
      AND (expires_at is null or expires_at > now())
      AND (max_uses is null or times_used < max_uses)
    RETURNING discount_type, discount_value INTO v_promo;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Promo code is invalid, expired, or fully claimed.';
    END IF;

    IF v_promo.discount_type = 'percent' THEN
      v_computed_discount := floor(
        (v_computed_subtotal::numeric * v_promo.discount_value::numeric) / 100
      )::integer;
    ELSE
      v_computed_discount := v_promo.discount_value;
    END IF;

    -- Clamp all promo discounts to the valid range. This also protects
    -- against malformed legacy promo rows with negative discount values.
    v_computed_discount := greatest(
      0,
      least(v_computed_subtotal, v_computed_discount)
    );
  END IF;

  v_computed_total := v_computed_subtotal - v_computed_discount;

  -- 4. Verify payment amounts match
  IF p_amount_paid IS NULL OR p_amount_paid <> v_computed_total THEN
    RAISE EXCEPTION 'Payment mismatch: expected exactly %, got %', v_computed_total, p_amount_paid;
  END IF;

  -- Validate promoter link if provided
  IF p_promoter_link_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.promoter_links
      WHERE id = p_promoter_link_id
        AND event_id = p_event_id
        AND active = true
    ) THEN
      -- Invalid, inactive, or wrong-event link: drop attribution silently.
      -- A bad ref code must never block checkout, only drop attribution.
      p_promoter_link_id := NULL;
    END IF;
  END IF;

  -- Determine final recipient info for tickets and delivery
  IF p_is_gift THEN
    v_actual_recipient_email := coalesce(p_recipient_email, p_buyer_email);
    v_actual_recipient_name := coalesce(p_recipient_name, p_buyer_name);
  ELSE
    v_actual_recipient_email := p_buyer_email;
    v_actual_recipient_name := p_buyer_name;
  END IF;

  -- 5. Create order
  INSERT INTO public.orders (
    event_id, user_id, buyer_name, buyer_email, buyer_phone,
    subtotal_kobo, discount_kobo, total_kobo, promo_code_id, status, payment_reference,
    is_gift, recipient_name, recipient_email, gift_message, access_code,
    promoter_link_id, checkout_answers
  ) VALUES (
    p_event_id, p_user_id, p_buyer_name, p_buyer_email, p_buyer_phone,
    v_computed_subtotal, v_computed_discount, v_computed_total, p_promo_code_id, 'paid', p_payment_reference,
    p_is_gift, p_recipient_name, p_recipient_email, p_gift_message, p_access_code,
    p_promoter_link_id, p_checkout_answers
  ) RETURNING id INTO v_order_id;

  -- 6. Generate tickets and update counts
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_tickets) LOOP
    v_ticket_type_id := (v_item->>'ticketTypeId')::uuid;
    v_count := (v_item->>'count')::integer;

    SELECT * INTO v_ticket_type FROM public.ticket_types WHERE id = v_ticket_type_id;

    -- Update sold count
    UPDATE public.ticket_types 
    SET quantity_sold = quantity_sold + v_count 
    WHERE id = v_ticket_type_id;

    -- Insert order_item
    INSERT INTO public.order_items (
      order_id, ticket_type_id, quantity, unit_price_kobo
    ) VALUES (
      v_order_id, v_ticket_type_id, v_count, v_ticket_type.price_kobo
    ) RETURNING id INTO v_order_item_id;

    -- Insert tickets
    FOR i in 1..v_count LOOP
      INSERT INTO public.tickets (
        order_item_id, attendee_name, attendee_email, status, checkout_answers
      ) VALUES (
        v_order_item_id, 
        coalesce(v_item->'attendee_names'->>(i-1), v_actual_recipient_name),
        coalesce(v_item->'attendee_emails'->>(i-1), v_actual_recipient_email),
        'valid',
        v_item->'answers'
      ) RETURNING id INTO v_new_ticket_id;
      
      v_ticket_ids := array_append(v_ticket_ids, v_new_ticket_id);
    END LOOP;
  END LOOP;

  -- 7. Create inbox messages
  
  -- Ticket delivery message to the actual recipient
  INSERT INTO public.messages (
    recipient_id, recipient_email, type, title, body, related_order_id, related_ticket_ids
  ) VALUES (
    CASE WHEN p_is_gift THEN null ELSE p_user_id END, 
    v_actual_recipient_email, 
    'ticket_delivery',
    CASE WHEN p_is_gift THEN 'You received a gift for ' || v_event.title || ' 🎁' ELSE 'Your tickets for ' || v_event.title || ' are ready 🎟️' END,
    CASE WHEN p_is_gift 
      THEN 'You received a gift from ' || p_buyer_name || '!' || coalesce(E'\n\n"' || p_gift_message || '"', '') || E'\n\nYour tickets for ' || v_event.title || ' are ready!' 
      ELSE 'Your tickets for ' || v_event.title || ' are ready!' 
    END || E'\n\nDate: ' || v_event.start_datetime::date || E'\nLocation: ' || coalesce(v_event.venue_name, 'Online') || E'\n\nClick the link below to view your tickets.',
    v_order_id, v_ticket_ids
  );

  -- Payment receipt message to the purchaser
  IF p_is_gift THEN
    INSERT INTO public.messages (
      recipient_id, recipient_email, type, title, body, related_order_id, related_ticket_ids
    ) VALUES (
      p_user_id, p_buyer_email, 'system',
      'Order Confirmation: ' || v_event.title,
      'Thank you for your purchase!' || E'\n\n' ||
      'You bought ' || array_length(v_ticket_ids, 1) || ' ticket(s) as a gift for ' || v_actual_recipient_name || ' (' || v_actual_recipient_email || ').' || E'\n\n' ||
      'Total Paid: ₦' || (v_computed_total / 100)::text || E'\n' ||
      'Payment Reference: ' || p_payment_reference,
      v_order_id, array[]::uuid[]
    );
  END IF;

  RETURN v_order_id;
END;
$$;
 THEN
      RAISE EXCEPTION 'Ticket quantities must be positive whole numbers';
    END IF;

    BEGIN
      v_ticket_type_id := (v_item->>'ticketTypeId')::uuid;
      v_count := (v_item->>'count')::integer;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Invalid ticket selection';
    END;
  END LOOP;

  IF (
    SELECT count(*) <> count(DISTINCT (value->>'ticketTypeId')::uuid)
    FROM jsonb_array_elements(p_tickets)
  ) THEN
    RAISE EXCEPTION 'A ticket type can only appear once per order';
  END IF;

  -- Lock selected ticket types in a stable UUID order. This keeps
  -- concurrent checkouts from overselling inventory and avoids deadlocks
  -- caused by buyers selecting the same tiers in different orders.
  FOR v_ticket_type IN
    SELECT tt.*
    FROM public.ticket_types AS tt
    WHERE tt.id IN (
      SELECT (value->>'ticketTypeId')::uuid
      FROM jsonb_array_elements(p_tickets)
    )
    ORDER BY tt.id
    FOR UPDATE OF tt
  LOOP
    SELECT (value->>'count')::integer
    INTO v_count
    FROM jsonb_array_elements(p_tickets)
    WHERE (value->>'ticketTypeId')::uuid = v_ticket_type.id;

    v_locked_ticket_type_count := v_locked_ticket_type_count + 1;

    IF v_ticket_type.event_id <> p_event_id THEN
      RAISE EXCEPTION 'Ticket type does not belong to this event';
    END IF;

    IF v_count > v_ticket_type.max_per_order THEN
      RAISE EXCEPTION 'You can purchase at most % of this ticket per order',
        v_ticket_type.max_per_order;
    END IF;

    IF v_ticket_type.sales_start_at IS NOT NULL
       AND v_ticket_type.sales_start_at > now() THEN
      RAISE EXCEPTION 'Ticket sales have not started for %', v_ticket_type.name;
    END IF;

    IF v_ticket_type.sales_end_at IS NOT NULL
       AND v_ticket_type.sales_end_at <= now() THEN
      RAISE EXCEPTION 'Ticket sales have ended for %', v_ticket_type.name;
    END IF;

    IF v_ticket_type.quantity_available - v_ticket_type.quantity_sold < v_count THEN
      RAISE EXCEPTION 'Not enough tickets available for %', v_ticket_type.name;
    END IF;

    IF v_computed_subtotal::numeric
       + (v_ticket_type.price_kobo::numeric * v_count) > 2147483647 THEN
      RAISE EXCEPTION 'Order total is too large';
    END IF;

    v_computed_subtotal := v_computed_subtotal + (v_ticket_type.price_kobo * v_count);
  END LOOP;

  IF v_locked_ticket_type_count <> jsonb_array_length(p_tickets) THEN
    RAISE EXCEPTION 'One or more selected ticket types could not be found';
  END IF;

  -- 3. Process promo code if provided
  IF p_promo_code_id is not null THEN
    UPDATE public.promo_codes
    SET times_used = times_used + 1
    WHERE id = p_promo_code_id
      AND event_id = p_event_id
      AND active = true
      AND (expires_at is null or expires_at > now())
      AND (max_uses is null or times_used < max_uses)
    RETURNING discount_type, discount_value INTO v_promo;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Promo code is invalid, expired, or fully claimed.';
    END IF;

    IF v_promo.discount_type = 'percent' THEN
      v_computed_discount := (v_computed_subtotal * v_promo.discount_value) / 100;
    ELSE
      v_computed_discount := v_promo.discount_value;
    END IF;

    IF v_computed_discount > v_computed_subtotal THEN
      v_computed_discount := v_computed_subtotal;
    END IF;
  END IF;

  v_computed_total := v_computed_subtotal - v_computed_discount;

  -- 4. Verify payment amounts match
  IF p_amount_paid IS NULL OR p_amount_paid <> v_computed_total THEN
    RAISE EXCEPTION 'Payment mismatch: expected exactly %, got %', v_computed_total, p_amount_paid;
  END IF;

  -- Validate promoter link if provided
  IF p_promoter_link_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.promoter_links
      WHERE id = p_promoter_link_id
        AND event_id = p_event_id
        AND active = true
    ) THEN
      -- Invalid, inactive, or wrong-event link: drop attribution silently.
      -- A bad ref code must never block checkout, only drop attribution.
      p_promoter_link_id := NULL;
    END IF;
  END IF;

  -- Determine final recipient info for tickets and delivery
  IF p_is_gift THEN
    v_actual_recipient_email := coalesce(p_recipient_email, p_buyer_email);
    v_actual_recipient_name := coalesce(p_recipient_name, p_buyer_name);
  ELSE
    v_actual_recipient_email := p_buyer_email;
    v_actual_recipient_name := p_buyer_name;
  END IF;

  -- 5. Create order
  INSERT INTO public.orders (
    event_id, user_id, buyer_name, buyer_email, buyer_phone,
    subtotal_kobo, discount_kobo, total_kobo, promo_code_id, status, payment_reference,
    is_gift, recipient_name, recipient_email, gift_message, access_code,
    promoter_link_id, checkout_answers
  ) VALUES (
    p_event_id, p_user_id, p_buyer_name, p_buyer_email, p_buyer_phone,
    v_computed_subtotal, v_computed_discount, v_computed_total, p_promo_code_id, 'paid', p_payment_reference,
    p_is_gift, p_recipient_name, p_recipient_email, p_gift_message, p_access_code,
    p_promoter_link_id, p_checkout_answers
  ) RETURNING id INTO v_order_id;

  -- 6. Generate tickets and update counts
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_tickets) LOOP
    v_ticket_type_id := (v_item->>'ticketTypeId')::uuid;
    v_count := (v_item->>'count')::integer;

    SELECT * INTO v_ticket_type FROM public.ticket_types WHERE id = v_ticket_type_id;

    -- Update sold count
    UPDATE public.ticket_types 
    SET quantity_sold = quantity_sold + v_count 
    WHERE id = v_ticket_type_id;

    -- Insert order_item
    INSERT INTO public.order_items (
      order_id, ticket_type_id, quantity, unit_price_kobo
    ) VALUES (
      v_order_id, v_ticket_type_id, v_count, v_ticket_type.price_kobo
    ) RETURNING id INTO v_order_item_id;

    -- Insert tickets
    FOR i in 1..v_count LOOP
      INSERT INTO public.tickets (
        order_item_id, attendee_name, attendee_email, status, checkout_answers
      ) VALUES (
        v_order_item_id, 
        coalesce(v_item->'attendee_names'->>(i-1), v_actual_recipient_name),
        coalesce(v_item->'attendee_emails'->>(i-1), v_actual_recipient_email),
        'valid',
        v_item->'answers'
      ) RETURNING id INTO v_new_ticket_id;
      
      v_ticket_ids := array_append(v_ticket_ids, v_new_ticket_id);
    END LOOP;
  END LOOP;

  -- 7. Create inbox messages
  
  -- Ticket delivery message to the actual recipient
  INSERT INTO public.messages (
    recipient_id, recipient_email, type, title, body, related_order_id, related_ticket_ids
  ) VALUES (
    CASE WHEN p_is_gift THEN null ELSE p_user_id END, 
    v_actual_recipient_email, 
    'ticket_delivery',
    CASE WHEN p_is_gift THEN 'You received a gift for ' || v_event.title || ' 🎁' ELSE 'Your tickets for ' || v_event.title || ' are ready 🎟️' END,
    CASE WHEN p_is_gift 
      THEN 'You received a gift from ' || p_buyer_name || '!' || coalesce(E'\n\n"' || p_gift_message || '"', '') || E'\n\nYour tickets for ' || v_event.title || ' are ready!' 
      ELSE 'Your tickets for ' || v_event.title || ' are ready!' 
    END || E'\n\nDate: ' || v_event.start_datetime::date || E'\nLocation: ' || coalesce(v_event.venue_name, 'Online') || E'\n\nClick the link below to view your tickets.',
    v_order_id, v_ticket_ids
  );

  -- Payment receipt message to the purchaser
  IF p_is_gift THEN
    INSERT INTO public.messages (
      recipient_id, recipient_email, type, title, body, related_order_id, related_ticket_ids
    ) VALUES (
      p_user_id, p_buyer_email, 'system',
      'Order Confirmation: ' || v_event.title,
      'Thank you for your purchase!' || E'\n\n' ||
      'You bought ' || array_length(v_ticket_ids, 1) || ' ticket(s) as a gift for ' || v_actual_recipient_name || ' (' || v_actual_recipient_email || ').' || E'\n\n' ||
      'Total Paid: ₦' || (v_computed_total / 100)::text || E'\n' ||
      'Payment Reference: ' || p_payment_reference,
      v_order_id, array[]::uuid[]
    );
  END IF;

  RETURN v_order_id;
END;
$$;


-- Paid ticket creation is a trusted server-side operation. The free checkout
-- wrapper is SECURITY DEFINER and calls this function as its owner.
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
  v_function regprocedure := to_regprocedure(
    'public.process_checkout(uuid,uuid,text,text,text,jsonb,integer,text,uuid,boolean,text,text,text,text,uuid,jsonb)'
  );
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Expected process_checkout function was not found';
  END IF;
  IF has_function_privilege('anon', v_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Browser roles must not execute paid checkout directly';
  END IF;
  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must execute the verified checkout function';
  END IF;
END;
$$;
