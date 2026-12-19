-- The private service API (/api/v1, docs/private-api.md).
--
-- * api_clients: one per firm that calls the API. Each is bound to its own
--   sender account, which owns every envelope the firm makes, so the firm's
--   envelopes also show on that account's dashboard. One account serves at
--   most one firm, so two firms never share an owner.
-- * api_keys: the keys a firm calls with. Only the SHA-256 of a key is kept;
--   the key itself is shown once, when it is made. A firm may hold more than
--   one key at a time so a key can be replaced without a gap.
-- * envelopes.api_client_id and external_ref: which firm made an envelope
--   through the API, and the firm's own reference for it. The unique index
--   is what stops a repeated or concurrent request from making a second
--   envelope for the same reference.
-- * envelopes.api_lease_until: while one request is setting up or sending a
--   firm's draft, a repeat of it is turned away instead of changing the
--   same draft at the same time. A lease left by a request that died runs
--   out on its own.

create table if not exists public.api_clients (
  id text primary key,
  name text not null,
  user_id text not null unique references public."user"(id) on delete cascade,
  created_at bigint not null
);

create table if not exists public.api_keys (
  id text primary key,
  client_id text not null references public.api_clients(id) on delete cascade,
  key_hash text not null unique check (length(key_hash) = 64),
  key_prefix text not null,
  created_at bigint not null,
  revoked_at bigint,
  last_used_at bigint
);

alter table public.envelopes
  add column if not exists api_client_id text
    references public.api_clients(id) on delete set null,
  add column if not exists external_ref text
    check (external_ref is null or length(external_ref) between 1 and 200),
  add column if not exists api_lease_until bigint;

create unique index if not exists idx_envelopes_api_client_external_ref
  on public.envelopes (api_client_id, external_ref)
  where api_client_id is not null and external_ref is not null;
