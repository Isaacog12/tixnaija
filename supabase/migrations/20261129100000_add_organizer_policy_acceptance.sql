-- Record mandatory organizer policy acceptance on every new application.
alter table public.organizer_applications
  add column if not exists policy_accepted_at timestamptz,
  add column if not exists policy_version text;

create or replace function public.require_organizer_policy_acceptance()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.policy_accepted_at is null
     or new.policy_version is null
     or btrim(new.policy_version) = '' then
    raise exception 'You must accept the current TixNaija Organizer Policy before applying';
  end if;

  if new.policy_accepted_at > now() + interval '5 minutes' then
    raise exception 'Invalid organizer policy acceptance timestamp';
  end if;

  return new;
end;
$$;

drop trigger if exists organizer_applications_require_policy_acceptance
  on public.organizer_applications;

create trigger organizer_applications_require_policy_acceptance
before insert on public.organizer_applications
for each row
execute function public.require_organizer_policy_acceptance();

comment on column public.organizer_applications.policy_accepted_at is
  'Timestamp when the applicant accepted the organizer policy.';
comment on column public.organizer_applications.policy_version is
  'Version identifier of the organizer policy accepted by the applicant.';
