# SignuDoc for the firm at sign.calilawyer.com

The firm's install is [`wrangler.calilawyer.jsonc`](../wrangler.calilawyer.jsonc). It is a separate Worker (`signudoc-calilawyer`) with its own container, R2 bucket (`signudoc-calilawyer-documents`) and Postgres database, so the firm's documents never share storage with the install at `sign.arshshah.com`. Its public address is set to `https://sign.calilawyer.com` in the same file.

Nothing deploys it automatically: `.github/workflows/deploy-cloudflare.yml` deploys only `wrangler.jsonc`. Deploy by hand, in this order.

## Steps

Only the nameserver change at the registrar (step 1.3) needs the domain owner. Everything else is done with access to the firm's Cloudflare account.

1. **DNS.** Cloudflare can serve `sign.calilawyer.com` only when `calilawyer.com` is a zone on the same Cloudflare account. It is on Netlify DNS today (nameservers `dns1.p01.nsone.net` to `dns4.p01.nsone.net`), which also holds the records for `app.calilawyer.com` and the firm's email.
   1. In Cloudflare, add `calilawyer.com` as a full-setup zone and let it import the existing records.
   2. Compare every imported record with Netlify DNS (the `app` record, `MX`, `SPF`, `DKIM`, `DMARC`, verification `TXT` records) and fix any difference. Set every imported `A` and `CNAME` record to **DNS only**, not proxied: Cloudflare's import can proxy them, and proxying `app.calilawyer.com` in front of Netlify can break that site's certificate.
   3. At the registrar, replace the nameservers with the two Cloudflare gives you. Keep the Netlify records until the zone shows Active.
2. **Database.** Create a Postgres database for the firm (pooling off) and run `npx wrangler secret put DATABASE_URL -c wrangler.calilawyer.jsonc`.
3. **Setup token.** Run `npx wrangler secret put SETUP_TOKEN -c wrangler.calilawyer.jsonc` with a long random value. Whoever opens `/setup` first becomes the install's owner, and the page asks for this value, so set it before the site is public and give it only to the person doing setup.
4. **Bucket.** Run `npx wrangler r2 bucket create signudoc-calilawyer-documents`.
5. **Deploy.** With Docker running, `npx wrangler deploy -c wrangler.calilawyer.jsonc`. Wrangler attaches `sign.calilawyer.com` as a custom domain once the zone is active.
6. **Set the site up straight away** at `https://sign.calilawyer.com/setup`, then turn on Email Sending for `sign.calilawyer.com` (the same domain as the sending address, which keeps Cloudflare's sending records off the domain the firm's own mail uses; see [cloudflare/README.md](../cloudflare/README.md#set-it-up), step 5) and send from `documents@sign.calilawyer.com`.

Other settings, such as `ANTHROPIC_API_KEY` or the Google OAuth client, are set on the firm's Worker with `npx wrangler secret put <NAME> -c wrangler.calilawyer.jsonc`.

## Updates

The GitHub deploy workflow deploys only `wrangler.jsonc`, so a release or fix merged to `main` reaches `sign.arshshah.com` but not the firm's install. After each update, redeploy the firm's install by hand with `npx wrangler deploy -c wrangler.calilawyer.jsonc`.
