-- Authenticated users may create their own basic profile row only.
-- The signup trigger and trusted service-role workflows own privileged fields
-- such as is_organizer, is_admin, suspended, payout credentials, and KYC data.

REVOKE INSERT ON public.profiles FROM authenticated;

GRANT INSERT (
  id,
  full_name,
  username,
  is_public,
  organizer_slug,
  bio,
  banner_url,
  phone,
  avatar_url
) ON public.profiles TO authenticated;

DO $$
BEGIN
  IF has_table_privilege('authenticated', 'public.profiles', 'INSERT') THEN
    RAISE EXCEPTION 'Authenticated users must not have unrestricted INSERT on profiles';
  END IF;

  IF has_column_privilege('authenticated', 'public.profiles', 'is_organizer', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'is_verified_organizer', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'suspended', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'paystack_subaccount_code', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'subaccount_created_at', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'bank_name', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'bank_account_number', 'INSERT')
     OR has_column_privilege('authenticated', 'public.profiles', 'bank_account_name', 'INSERT') THEN
    RAISE EXCEPTION 'Authenticated users must not insert privileged profile fields';
  END IF;
END;
$$;
