-- ============================================================
-- ADMIN ROLE MANAGEMENT RPCs
-- ============================================================

-- Grant admin role to a user
create or replace function public.admin_set_admin_role(
  p_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Caller must be an admin
  if not exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Unauthorized: admin access required';
  end if;

  -- Check if user exists
  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'User not found';
  end if;

  -- Insert admin role if not already present
  insert into public.user_roles (user_id, role)
  values (p_user_id, 'admin')
  on conflict (user_id, role) do nothing;
end;
$$;

-- Revoke admin role from a user
create or replace function public.admin_remove_admin_role(
  p_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Caller must be an admin
  if not exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Unauthorized: admin access required';
  end if;

  -- Prevent removing admin role from yourself
  if p_user_id = auth.uid() then
    raise exception 'Cannot remove admin role from yourself';
  end if;

  -- Delete admin role if present
  delete from public.user_roles
  where user_id = p_user_id and role = 'admin';

  if not found then
    raise exception 'User does not have admin role';
  end if;
end;
$$;