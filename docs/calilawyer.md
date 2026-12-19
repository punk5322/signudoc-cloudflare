# SignuDoc for the firm at sign.calilawyer.com

The firm's install is the `calilawyer` environment in [`wrangler.jsonc`](../wrangler.jsonc). It is a separate Worker (`signudoc-calilawyer`) with its own container, R2 bucket (`signudoc-calilawyer-documents`) and Postgres database, so the firm's documents never share storage with the install at `sign.arshshah.com`. Its public address is set to `https://sign.calilawyer.com` in the same file.

Nothing deploys it automatically: `.github/workflows/deploy-cloudflare.yml` deploys only the default environment. Deploy by hand, in this order.

## Steps

1. **DNS (needs the domain owner).** Cloudflare can serve `sign.calilawyer.com` only when `calilawyer.com` is a zone on the same Cloudflare account. It is on Netlify DNS today (nameservers `dns1.p01.nsone.net` to `dns4.p01.nsone.net`), which also holds the records for `app.calilawyer.com` and the firm's email.
   1. In Cloudflare, add `calilawyer.com` as a full-setup zone and let it import the existing records.
   2. Compare every imported record with Netlify DNS (the `app` record, `MX`, `SPF`, `DKIM`, `DMARC`, verification `TXT` records) and fix any difference.
   3. At the registrar, replace the nameservers with the two Cloudflare gives you. Keep the Netlify records until the zone shows Active.
2. **Database.** Create a Postgres database for the firm (pooling off) and run `npx wrangler secret put DATABASE_URL --env calilawyer`.
3. **Bucket.** Run `npx wrangler r2 bucket create signudoc-calilawyer-documents`.
4. **Deploy.** With Docker running, `npx wrangler deploy --env calilawyer`. Wrangler attaches `sign.calilawyer.com` as a custom domain once the zone is active.
5. **Set the site up straight away** at `https://sign.calilawyer.com/setup`, then turn on Email Sending for `calilawyer.com` (see [cloudflare/README.md](../cloudflare/README.md#set-it-up), step 5) and send from an address such as `documents@sign.calilawyer.com`.

Other settings, such as `ANTHROPIC_API_KEY` or the Google OAuth client, are set per environment with `npx wrangler secret put <NAME> --env calilawyer`.
