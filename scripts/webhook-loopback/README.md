# Loopback webhook harness

A test-only harness that lets SignuDoc's real delivery worker, in a local production build, deliver a firm's webhook to a receiver on the same computer, with the webhook URL check left exactly as it ships. Nothing here is part of the built app, and nothing leaves the computer.

## How the delivery reaches 127.0.0.1

The URL check refuses local addresses, and it should, so the firm's webhook URL is `https://203.0.113.10/api/webhooks/signudoc`. 203.0.113.10 is in TEST-NET-3, a range reserved for documentation that no real host uses, and the check accepts it as a public address on port 443.

The server is started with Node's own proxy support (`NODE_USE_ENV_PROXY=1`, `HTTPS_PROXY=http://127.0.0.1:47432`), so that request goes to `egress-proxy.mjs` as a `CONNECT 203.0.113.10:443`. The proxy, on 127.0.0.1:

- tunnels that one host and port, and answers `403` to every other, so the server has no other way out;
- ends TLS with a disposable certificate for 203.0.113.10 from `make-certs.sh`, which the server trusts through `NODE_EXTRA_CA_CERTS` and nothing else does;
- forwards the request unchanged, headers and body, as plain HTTP to one fixed receiver on 127.0.0.1;
- with `--fail-first completed`, as `start.sh` runs it, answers `502` to the first attempt of each `envelope.completed` delivery without forwarding it, so the receiver sees only the worker's automatic retry.

No code path, setting or flag in the app changes: the server runs the same build with the same URL check, signature and retry schedule. A URL naming a local address is still refused when the webhook is added and again before every delivery; the self-test checks both.

## Self-test

Uses `receiver.mjs`, a synthetic receiver that checks signatures and repeats the way the webhook documentation says.

```bash
docker run -d --name loopback-pg -e POSTGRES_USER=signudoc -e POSTGRES_PASSWORD=signudoc \
  -e POSTGRES_DB=signudoc_loopback -p 127.0.0.1:55456:5432 postgres:17
export DATABASE_URL=postgres://signudoc:signudoc@127.0.0.1:55456/signudoc_loopback
npx next build
scripts/webhook-loopback/start.sh /tmp/loopback selftest
node scripts/webhook-loopback/selftest.mjs --base http://127.0.0.1:3300 --repo . \
  --secrets /tmp/loopback/secrets --outbox /tmp/loopback/outbox \
  --proxy-log /tmp/loopback/logs/proxy.jsonl --receiver-log /tmp/loopback/logs/receiver.jsonl \
  --kept /tmp/loopback/kept
scripts/webhook-loopback/stop.sh /tmp/loopback
docker rm -f loopback-pg && rm -rf /tmp/loopback
```

It takes about seven minutes, most of it waiting for the one-minute retry and for a signature to pass the 300-second window. It checks:

1. The operator command refuses `https://127.0.0.1:3598/...`, `http://127.0.0.1:3598/...`, `https://localhost/...` and `https://127.0.0.1/...`, and the delivery worker refuses a local URL written straight into the database, once and for good.
2. A firm makes and sends an envelope; three repeats of the same request answer the same envelope and email nobody again.
3. `envelope.sent` reaches the receiver and verifies with the firm's secret, carrying its `externalRef`.
4. Both signers sign through the signing page's API. `envelope.completed` gets the forced `502`, then the automatic retry about a minute later delivers it with the same delivery and event id, the same body and a fresh signature.
5. The status reads completed, and the event's links serve the sealed PDF and certificate matching the status's hashes.
6. A replay of the delivered request is ignored by its id; the same request after 300 seconds is refused as stale.
7. The void call closes a draft, emails nobody, and the receiver gets `envelope.voided`.
8. Another firm's envelope goes only to that firm's webhook, its webhook hears nothing of the first firm's, and the proxy was asked for no other host.

## Paired run with a case management system

`start.sh <work folder> cms` forwards to the CMS receiver at `127.0.0.1:3598` instead and starts no synthetic receiver. Its setup writes, each to its own mode-600 file in `<work folder>/secrets`, never printed:

| File                    | For the CMS                                     |
| ----------------------- | ----------------------------------------------- |
| `firm-a-api-key`        | `SIGNUDOC_API_KEY`                              |
| `firm-a-webhook-secret` | `SIGNUDOC_WEBHOOK_SECRET`                       |
| `firm-a-staff-password` | Signing in as firm A's staff in the editor      |
| `setup.json`            | Ids, the staff account's email, the webhook URL |

`SIGNUDOC_BASE_URL` is `http://127.0.0.1:3300`. The CMS reads the two values from the files, for example `export SIGNUDOC_API_KEY="$(cat <work folder>/secrets/firm-a-api-key)"`, and is restarted with them. The proxy and server logs in `<work folder>/logs` hold no secret: the proxy logs each request's delivery id, event, envelope, `externalRef`, the signature's timestamp, and SHA-256 digests of the body and signature header.
