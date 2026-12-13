-- Neon Auth identity registration (ADR 0006 §3).
--
-- Managed Neon Auth (Better Auth) keeps users in neon_auth."user" on the same
-- branch; Gymplus cannot add triggers to that managed schema. App tables keep
-- their foreign keys to the Gymplus-owned auth.users registry, and a member's
-- id is registered there on first join from the Neon Auth record:
--
--   * only an id that exists in neon_auth."user" and is not banned is
--     registered, so a validly signed token for a deleted or banned Neon Auth
--     user still cannot create a profile (the W2 "unknown identity" guarantee);
--   * only the id is copied: no email or name leaves Neon Auth;
--   * erasure is unchanged (tombstones + ledger, W5): a registered id is never
--     re-activated, because join refuses tombstoned ids before profiles.
--
-- Fails fast if Neon Auth is not enabled on the target branch (tests provide a
-- stand-in in db/tests/test_shim.sql).

do $$
begin
  if to_regclass('neon_auth."user"') is null then
    raise exception 'neon_auth."user" not found: enable Neon Auth on this branch before applying migrations (OPERATIONS §3)';
  end if;
end
$$;

create or replace function private.register_identity(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into auth.users (id)
  select u.id from neon_auth."user" u
   where u.id = p_user_id and u.banned is not true
  on conflict (id) do nothing;
  return exists (select 1 from auth.users where id = p_user_id);
end
$$;

revoke all on function private.register_identity(uuid) from public, anon, authenticated;
grant execute on function private.register_identity(uuid) to service_role;
