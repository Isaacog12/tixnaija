-- Public box-office pages must not expose buyer-only profiles or profiles
-- that their owners marked private. Only actual organizer-role profiles that
-- have opted into public visibility are returned.
CREATE OR REPLACE VIEW public.public_organizer_profiles AS
SELECT
  p.id,
  p.full_name,
  p.username,
  p.organizer_slug,
  p.avatar_url,
  p.banner_url,
  p.bio,
  p.is_verified_organizer
FROM public.profiles AS p
WHERE p.is_public IS TRUE
  AND EXISTS (
    SELECT 1
    FROM public.user_roles AS r
    WHERE r.user_id = p.id
      AND r.role = 'organizer'::public.app_role
  );

COMMENT ON VIEW public.public_organizer_profiles IS
  'Public-facing projection of approved organizer profiles only. Respects profiles.is_public and never exposes buyer-only profiles.';
