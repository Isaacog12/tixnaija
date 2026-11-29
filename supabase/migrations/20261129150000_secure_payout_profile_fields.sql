-- Bank and payout account details must only be written after the Edge
-- Function has verified the account with Paystack and created the subaccount.
-- Authenticated users retain read access, but cannot directly change these
-- payout destination fields through the Data API.

REVOKE UPDATE (bank_name, bank_account_number, bank_account_name)
  ON public.profiles
  FROM authenticated;

DO $$
BEGIN
  IF has_column_privilege('authenticated', 'public.profiles', 'bank_name', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.profiles', 'bank_account_number', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.profiles', 'bank_account_name', 'UPDATE') THEN
    RAISE EXCEPTION 'Authenticated users must not directly update payout destination fields';
  END IF;
END;
$$;
