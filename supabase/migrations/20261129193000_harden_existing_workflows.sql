-- Harden existing buyer, organizer, and admin workflows.
-- This migration is staged in GitHub only; it has not been applied to production.

CREATE OR REPLACE FUNCTION public.check_in_ticket(p_ticket_code text, p_event_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ticket_id uuid;
  v_status public.ticket_status;
  v_checked_in_at timestamptz;
  v_organizer_id uuid;
  v_attendee_name text;
  v_ticket_name text;
  v_event_status text;
  v_event_admin_cancelled boolean;
  v_event_end_datetime timestamptz;
  v_caller_uid uuid := auth.uid();
  v_is_admin boolean := false;
BEGIN
  IF v_caller_uid IS NULL OR NOT public.current_user_is_active() THEN
    RETURN json_build_object('success', false, 'error', 'Not authorized');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = v_caller_uid AND role = 'admin'
  ) INTO v_is_admin;

  -- Lock both the ticket and event so a concurrent takedown cannot race a check-in.
  SELECT
    t.id,
    t.status,
    t.checked_in_at,
    t.attendee_name,
    e.organizer_id,
    tt.name,
    e.status::text,
    e.admin_cancelled,
    e.end_datetime
  INTO
    v_ticket_id,
    v_status,
    v_checked_in_at,
    v_attendee_name,
    v_organizer_id,
    v_ticket_name,
    v_event_status,
    v_event_admin_cancelled,
    v_event_end_datetime
  FROM public.tickets t
  JOIN public.order_items oi ON oi.id = t.order_item_id
  JOIN public.ticket_types tt ON tt.id = oi.ticket_type_id
  JOIN public.events e ON e.id = tt.event_id
  WHERE t.ticket_code = p_ticket_code::uuid
    AND e.id = p_event_id
  FOR UPDATE OF t, e;

  IF v_ticket_id IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Invalid ticket for selected event');
  END IF;

  IF v_caller_uid != v_organizer_id AND NOT v_is_admin THEN
    RETURN json_build_object('success', false, 'error', 'Unauthorized for selected event');
  END IF;

  IF v_event_status <> 'published'
     OR coalesce(v_event_admin_cancelled, false)
     OR (v_event_end_datetime IS NOT NULL AND v_event_end_datetime < now()) THEN
    RETURN json_build_object('success', false, 'error', 'This event is not currently accepting check-ins');
  END IF;

  IF v_status = 'cancelled' THEN
    RETURN json_build_object('success', false, 'error', 'This ticket has been cancelled');
  END IF;

  IF v_status = 'checked_in' THEN
    RETURN json_build_object(
      'success', true,
      'already_checked_in', true,
      'checked_in_at', v_checked_in_at,
      'attendee_name', v_attendee_name,
      'ticket_name', v_ticket_name
    );
  END IF;

  UPDATE public.tickets
  SET status = 'checked_in', checked_in_at = now(), checked_in_by = v_caller_uid
  WHERE id = v_ticket_id AND status = 'valid';

  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'error', 'Ticket is no longer valid');
  END IF;

  RETURN json_build_object(
    'success', true,
    'already_checked_in', false,
    'checked_in_at', now(),
    'attendee_name', v_attendee_name,
    'ticket_name', v_ticket_name
  );
EXCEPTION WHEN invalid_text_representation THEN
  RETURN json_build_object('success', false, 'error', 'Invalid ticket code format');
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_ticket(p_ticket_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_organizer_id uuid;
  v_ticket_tier_id uuid;
  v_ticket_status public.ticket_status;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Lock the ticket so concurrent cancellation/check-in requests cannot
  -- increment the cancelled inventory counter more than once.
  SELECT e.organizer_id, oi.ticket_type_id, t.status
  INTO v_organizer_id, v_ticket_tier_id, v_ticket_status
  FROM public.tickets t
  JOIN public.order_items oi ON oi.id = t.order_item_id
  JOIN public.orders o ON o.id = oi.order_id
  JOIN public.events e ON e.id = o.event_id
  WHERE t.id = p_ticket_id
  FOR UPDATE OF t;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ticket not found';
  END IF;

  IF v_organizer_id <> auth.uid()
     AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
       WHERE user_id = auth.uid() AND role = 'admin'
     ) THEN
    RAISE EXCEPTION 'Not authorized to modify this ticket';
  END IF;

  IF v_ticket_status = 'checked_in' THEN
    RAISE EXCEPTION 'A checked-in ticket cannot be cancelled';
  END IF;

  IF v_ticket_status <> 'valid' THEN
    RAISE EXCEPTION 'This ticket is already cancelled or no longer valid';
  END IF;

  UPDATE public.tickets
  SET status = 'cancelled'
  WHERE id = p_ticket_id AND status = 'valid';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ticket is no longer valid';
  END IF;

  IF v_ticket_tier_id IS NOT NULL THEN
    UPDATE public.ticket_types
    SET quantity_cancelled = quantity_cancelled + 1
    WHERE id = v_ticket_tier_id;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_review_email_change(p_request_id uuid, p_approve boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor UUID := private.assert_admin();
  v_actor_email TEXT;
  v_req RECORD;
  v_event_started BOOLEAN;
  v_any_scanned BOOLEAN;
  v_is_self BOOLEAN;
  v_new_email text;
  v_old_email text;
BEGIN
  SELECT * INTO v_req
  FROM public.support_email_change_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF v_req.id IS NULL OR v_req.status != 'pending_admin' THEN
    RAISE EXCEPTION 'Request not found or already reviewed';
  END IF;

  v_is_self := (v_req.requested_by = v_actor);
  IF v_is_self AND p_approve THEN
    RAISE EXCEPTION 'You cannot approve your own email change request. Another administrator must review it.';
  END IF;

  v_new_email := lower(trim(v_req.new_email));
  v_old_email := lower(trim(v_req.old_email));

  IF p_approve THEN
    IF v_new_email !~* '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' THEN
      RAISE EXCEPTION 'Invalid email address format';
    END IF;
    IF split_part(v_new_email, '@', 2) = 'local' OR split_part(v_new_email, '@', 2) LIKE '%.local' THEN
      RAISE EXCEPTION 'A deliverable email address is required';
    END IF;

    SELECT (e.start_datetime <= now()) INTO v_event_started
    FROM public.orders o
    JOIN public.events e ON e.id = o.event_id
    WHERE o.id = v_req.order_id;

    IF v_event_started THEN
      RAISE EXCEPTION 'Cannot change ticket recipient: Event has already started';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM public.tickets t
      JOIN public.order_items oi ON oi.id = t.order_item_id
      WHERE oi.order_id = v_req.order_id
        AND t.checked_in_at IS NOT NULL
    ) INTO v_any_scanned;

    IF v_any_scanned THEN
      RAISE EXCEPTION 'Cannot change recipient: One or more tickets for this order have already been checked in';
    END IF;

    IF v_old_email IS DISTINCT FROM v_new_email THEN
      UPDATE public.tickets
      SET ticket_code = gen_random_uuid(), attendee_email = v_new_email
      WHERE order_item_id IN (
        SELECT id FROM public.order_items WHERE order_id = v_req.order_id
      );

      UPDATE public.orders
      SET buyer_email = v_new_email, recipient_email = v_new_email, updated_at = now()
      WHERE id = v_req.order_id;

      PERFORM public.queue_email_outbox(
        v_req.order_id,
        v_new_email,
        'ticket_confirmation',
        jsonb_build_object('order_id', v_req.order_id, 'note', 'reissued'),
        'email-change:' || p_request_id::text || ':reissue'
      );

      PERFORM public.queue_email_outbox(
        v_req.order_id,
        v_old_email,
        'ticket_email_change_security_alert',
        jsonb_build_object('order_id', v_req.order_id, 'new_email', v_new_email),
        'email-change:' || p_request_id::text || ':security-alert'
      );
    END IF;

    UPDATE public.support_email_change_requests
    SET status = 'approved', reviewed_by = v_actor, reviewed_at = now(), updated_at = now()
    WHERE id = p_request_id;
  ELSE
    UPDATE public.support_email_change_requests
    SET status = 'rejected', reviewed_by = v_actor, reviewed_at = now(), updated_at = now()
    WHERE id = p_request_id;
  END IF;

  SELECT email INTO v_actor_email FROM auth.users WHERE id = v_actor;
  INSERT INTO public.support_audit_logs (actor_id, actor_email, action, target_type, target_id, details)
  VALUES (
    v_actor,
    v_actor_email,
    CASE WHEN p_approve THEN 'approve_email_change' ELSE 'reject_email_change' END,
    'email_change_request',
    p_request_id::text,
    jsonb_build_object('approved', p_approve, 'order_id', v_req.order_id, 'new_email', v_new_email, 'self_approved', v_is_self)
  );

  RETURN jsonb_build_object('success', true, 'approved', p_approve);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_cancel_event(p_event_id uuid, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_buyer record;
  v_event record;
  v_caller uuid := auth.uid();
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = v_caller AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Unauthorized: admin access required';
  END IF;

  SELECT * INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Event not found';
  END IF;

  IF v_event.status <> 'published' OR v_event.admin_cancelled THEN
    RAISE EXCEPTION 'Only an active published event can be taken down';
  END IF;

  UPDATE public.events
  SET status = 'cancelled',
      cancelled_at = now(),
      admin_cancelled = true,
      organizer_note = COALESCE(p_note, 'Taken down by platform admin.')
  WHERE id = p_event_id;

  FOR v_buyer IN
    SELECT DISTINCT o.buyer_email, o.id AS order_id
    FROM public.orders o
    JOIN public.order_items oi ON oi.order_id = o.id
    JOIN public.tickets t ON t.order_item_id = oi.id
    WHERE o.event_id = p_event_id AND t.status = 'valid'
  LOOP
    INSERT INTO public.messages (
      recipient_email, type, title, body, related_order_id
    ) VALUES (
      v_buyer.buyer_email,
      'event_update',
      'Event Cancelled: ' || v_event.title,
      'This event has been taken down by the platform. ' || COALESCE(p_note, '') ||
      ' Please contact TixNaija support for refund assistance.',
      v_buyer.order_id
    );
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_undo_cancel_event(p_event_id uuid, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_event record;
  v_caller uuid := auth.uid();
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = v_caller AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Unauthorized: admin access required';
  END IF;

  SELECT * INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Event not found';
  END IF;

  IF v_event.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'This event was removed by an admin and cannot be restored.';
  END IF;

  IF NOT v_event.admin_cancelled OR v_event.status <> 'cancelled' THEN
    RAISE EXCEPTION 'Event was not cancelled by an admin.';
  END IF;

  UPDATE public.events
  SET status = 'published',
      cancelled_at = null,
      admin_cancelled = false,
      organizer_note = COALESCE(p_note, 'Platform admin has restored this event.')
  WHERE id = p_event_id;
END;
$function$;

 
-- The attendee page is also available to platform admins; allow the same
-- administrative role in the RPC rather than failing after the page guard.
CREATE OR REPLACE FUNCTION public.update_ticket_attendee(
  p_ticket_id uuid,
  p_attendee_name text,
  p_attendee_email text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_order_user_id uuid;
  v_order_id uuid;
  v_old_attendee_email text;
  v_event_id uuid;
  v_organizer_id uuid;
  v_ticket_status public.ticket_status;
  v_new_email text := lower(trim(coalesce(p_attendee_email, '')));
  v_email_changed boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT o.user_id, o.id, t.attendee_email, o.event_id, e.organizer_id, t.status
  INTO v_order_user_id, v_order_id, v_old_attendee_email, v_event_id, v_organizer_id, v_ticket_status
  FROM public.tickets t
  JOIN public.order_items oi ON oi.id = t.order_item_id
  JOIN public.orders o ON o.id = oi.order_id
  JOIN public.events e ON e.id = o.event_id
  WHERE t.id = p_ticket_id
  FOR UPDATE OF t;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ticket not found';
  END IF;

  IF v_order_user_id IS DISTINCT FROM auth.uid()
     AND v_organizer_id IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
       WHERE user_id = auth.uid() AND role = 'admin'
     ) THEN
    RAISE EXCEPTION 'Not authorized to modify this ticket';
  END IF;

  IF v_ticket_status <> 'valid' THEN
    RAISE EXCEPTION 'Only valid tickets can be edited';
  END IF;

  v_email_changed := nullif(v_new_email, '') IS NOT NULL
    AND v_new_email IS DISTINCT FROM lower(coalesce(v_old_attendee_email, ''));

  IF v_email_changed THEN
    UPDATE public.orders
    SET recipient_email = CASE WHEN lower(recipient_email) = lower(v_old_attendee_email) THEN v_new_email ELSE recipient_email END,
        buyer_email = CASE WHEN lower(buyer_email) = lower(v_old_attendee_email) THEN v_new_email ELSE buyer_email END
    WHERE id = v_order_id;

    DELETE FROM public.messages
    WHERE related_order_id = v_order_id
      AND lower(recipient_email) = lower(v_old_attendee_email);
  END IF;

  UPDATE public.tickets
  SET attendee_name = coalesce(nullif(trim(p_attendee_name), ''), attendee_name),
      ticket_code = CASE WHEN v_email_changed THEN gen_random_uuid() ELSE ticket_code END,
      attendee_email = CASE WHEN nullif(v_new_email, '') IS NOT NULL THEN v_new_email ELSE attendee_email END
  WHERE id = p_ticket_id;

  RETURN v_email_changed;
END;
$function$;
