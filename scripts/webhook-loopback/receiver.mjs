// A synthetic stand-in for the case management system's webhook receiver,
// for the harness's own self-test. It listens on 127.0.0.1 only and checks
// each request the way a receiver following docs/webhooks-and-drive.md does,
// written here independently of SignuDoc's code:
//
// - X-Signature is "t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${body}`>"
//   under the webhook's secret, and t must be within 300 seconds of now;
// - the payload id is remembered, so a repeat is answered 200 and ignored.
//
//   node receiver.mjs --secret-file <file> [--listen 127.0.0.1:47433]
//     [--path /api/webhooks/signudoc] [--keep <folder>] [--log <file>]
//
// --keep saves each accepted request's body and signature header, so the
// self-test can replay one. Logs hold no secret.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const secretFile = option("--secret-file");
const listen = option("--listen", "127.0.0.1:47433");
const hookPath = option("--path", "/api/webhooks/signudoc");
const keep = option("--keep");
const logFile = option("--log");
const TOLERANCE_SECONDS = 300;

if (!secretFile) {
  console.error("Needs --secret-file <file>.");
  process.exit(2);
}

const [host, port] = listen.split(":");

if (host !== "127.0.0.1") {
  console.error("The receiver listens on 127.0.0.1 only.");
  process.exit(2);
}

const secret = readFileSync(secretFile, "utf8").trim();
const seen = new Set();
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const log = (entry) => {
  const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
};

if (keep) mkdirSync(keep, { recursive: true });

function verify(header, body) {
  const parts = Object.fromEntries(
    String(header ?? "")
      .split(",")
      .map((part) => part.trim().split("=")),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return "no signature";
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_SECONDS) return "stale";
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected)
    ? "ok"
    : "bad signature";
}

http
  .createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const header = request.headers["x-signature"];
      const answer = (status, verdict, extra = {}) => {
        log({
          answered: status,
          bodySha256: sha256(body),
          path: request.url,
          signatureTimestamp: /t=(\d+)/.exec(String(header))?.[1] ?? null,
          verdict,
          ...extra,
        });
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ verdict }));
      };

      if (request.method !== "POST" || request.url !== hookPath) {
        answer(404, "not this receiver's path");
        return;
      }

      const verdict = verify(header, body);
      if (verdict !== "ok") {
        answer(401, verdict);
        return;
      }

      const payload = JSON.parse(body);
      const event = {
        envelopeId: payload.data?.envelope?.id ?? null,
        externalRef: payload.data?.envelope?.externalRef ?? null,
        payloadId: payload.id,
        type: payload.type,
      };

      if (seen.has(payload.id)) {
        answer(200, "duplicate ignored", event);
        return;
      }

      seen.add(payload.id);
      if (keep) {
        writeFileSync(
          path.join(keep, `${payload.id}.json`),
          JSON.stringify({ body, signature: header }),
        );
      }
      answer(200, "accepted", event);
    });
  })
  .listen(Number(port), host, () => log({ listening: listen, path: hookPath }));
