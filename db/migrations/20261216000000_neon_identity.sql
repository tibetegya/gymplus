-- Neon Auth identity registration (ADR 0006 §3).
--
-- Managed Neon Auth (Better Auth) keeps users in neon_auth."user" on the same
-- branch; Gymplus cannot add triggers to that managed schema. App tables keep
-- their foreign keys to the Gymplus-owned auth.users registry, and a member's
-- id is registered there from the Neon Auth record.
--
-- private.register_identity() is the identity gate for join and invitation
-- acceptance. It answers from the CURRENT Neon Auth row on every call, not from
-- an earlier registration, so it is false when the user:
--   * does not exist in neon_auth."user" (never signed up, or deleted since),
--   * is banned,
--   * has an unverified email, or
--   * has a password credential (Gymplus signs in by email code only; a
--     password account on someone's address is the account pre-hijacking shape,
--     ADR 0006 §4).
-- Only the id is copied: no email or name leaves Neon Auth. Erasure is
-- unchanged (tombstones + ledger, W5). The Neon Auth prerequisite is checked by
-- the FIRST migration (20261210000000_platform_baseline.sql).

create or replace function private.register_identity(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from neon_auth."user" u
     where u.id = p_user_id
       and u.banned is not true
       and u."emailVerified" is true
       and not exists (select 1 from neon_auth.account a where a."userId" = u.id and a."providerId" = 'credential')
  ) then
    return false;
  end if;
  insert into auth.users (id) values (p_user_id) on conflict (id) do nothing;
  return true;
end
$$;

revoke all on function private.register_identity(uuid) from public, anon, authenticated;
grant execute on function private.register_identity(uuid) to service_role;
