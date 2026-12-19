-- Webhook endpoints of a firm that uses the private API (docs/private-api.md).
--
-- webhook_endpoints.api_client_id: set for an endpoint added for one firm
-- with `npm run api-clients -- --add-webhook`. Such an endpoint is sent only
-- the events of envelopes that firm made through the API, so one firm's
-- system never hears about another's. Endpoints added in Settings leave it
-- null and are sent every envelope's events, as before.

alter table public.webhook_endpoints
  add column if not exists api_client_id text
    references public.api_clients(id) on delete cascade;

create index if not exists idx_webhook_endpoints_api_client_id
  on public.webhook_endpoints (api_client_id)
  where api_client_id is not null;
