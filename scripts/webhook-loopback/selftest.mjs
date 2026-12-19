// The harness's self-test: one run of the real delivery worker of a local
// production build, through the egress proxy, to the synthetic receiver.
//
//   node selftest.mjs --base http://127.0.0.1:3300 --repo <checkout> \
//     --secrets <folder> --outbox <EMAIL_CAPTURE_DIR> \
//     --proxy-log <file> --receiver-log <file> --kept <receiver --keep folder>
//
// The proxy must run with --fail-first and the receiver with firm A's secret
// and --keep. DATABASE_URL must be the server's. Every check prints PASS or
// FAIL; the exit status is the number of failures. Synthetic data only.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import pg from "pg";
import { PDFDocument, StandardFonts } from "pdf-lib";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) throw new Error(`Missing ${name}.`);
  return args[index + 1];
};
const base = option("--base");
const repo = option("--repo");
const secrets = option("--secrets");
const outbox = option("--outbox");
const proxyLog = option("--proxy-log");
const receiverLog = option("--receiver-log");
const kept = option("--kept");
const receiverUrl = "http://127.0.0.1:47433/api/webhooks/signudoc";

const setup = JSON.parse(
  readFileSync(path.join(secrets, "setup.json"), "utf8"),
);
const keyA = readFileSync(path.join(secrets, "firm-a-api-key"), "utf8").trim();
const keyB = readFileSync(path.join(secrets, "firm-b-api-key"), "utf8").trim();
const authSecret = readFileSync(
  path.join(secrets, "auth-secret"),
  "utf8",
).trim();
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const run = randomUUID().slice(0, 6);
let failures = 0;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
function check(ok, what) {
  if (!ok) failures += 1;
  console.log(`[${ok ? "PASS" : "FAIL"}] ${what}`);
}
async function waitFor(what, test, seconds) {
  for (let i = 0; i < seconds; i++) {
    const found = await test();
    if (found) return found;
    await sleep(1000);
  }
  throw new Error(`Timed out after ${seconds} s waiting for ${what}.`);
}

async function call(method, url, key, body) {
  const response = await fetch(`${base}${url}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    method,
  });
  const type = response.headers.get("content-type") ?? "";
  const json = type.includes("json") ? await response.json() : null;
  const bytes = json ? null : Buffer.from(await response.arrayBuffer());
  // Signing links carry a bearer token; it stays out of the transcript.
  const shown = url.replace(/(\/api\/signing\/)[^/]+/, "$1<token>");
  console.log(`  ${method} ${shown} -> ${response.status}`);
  return { bytes, headers: response.headers, json, status: response.status };
}

async function pdf(text) {
  const document = await PDFDocument.create();
  document.addPage([612, 792]).drawText(text, {
    font: await document.embedFont(StandardFonts.Helvetica),
    size: 14,
    x: 72,
    y: 700,
  });
  return Buffer.from(await document.save()).toString("base64");
}

const signers = (t) => [
  { email: `riley-${t}@signer.example.test`, name: "Riley Example" },
  { email: `casey-${t}@signer.example.test`, name: "Casey Example" },
];
const fields = [1, 2].map((signer) => ({
  height: 0.05,
  page: 1,
  signer,
  type: "signature",
  width: 0.3,
  x: 0.1,
  y: signer * 0.2,
}));
const body = async (t, extra = {}) => ({
  externalRef: `matter-${t}`,
  fields,
  pdfBase64: await pdf(`Synthetic retainer ${t}`),
  permittedUseConfirmed: true,
  signers: signers(t),
  title: `Synthetic retainer ${t}`,
  ...extra,
});

function mailTo(address) {
  return readdirSync(outbox)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => readFileSync(path.join(outbox, name), "utf8"))
    .filter((text) => [JSON.parse(text).to].flat().includes(address));
}

async function sign(email) {
  const token = mailTo(email)
    .map((text) => /\/sign\/([A-Za-z0-9_-]+)/.exec(text)?.[1])
    .filter(Boolean)
    .at(-1);
  if (!token) throw new Error(`No invitation reached ${email}.`);
  const session = await call("GET", `/api/signing/${token}`);
  const field = session.json.currentSignerFields.find(
    (candidate) => candidate.type === "signature",
  );
  await call("POST", `/api/signing/${token}/consent`, null, {
    disclosureVersion: session.json.disclosure.version,
  });
  const submitted = await call("POST", `/api/signing/${token}/submit`, null, {
    clientTimezoneOffsetMinutes: 0,
    fields: [
      {
        fieldId: field.id,
        inputMethod: "typed",
        type: "signature",
        value: "Signed Example",
      },
    ],
  });
  check(
    submitted.status === 200,
    `${email} signed through the signing page's API`,
  );
}

const received = (type, envelopeId) =>
  lines(receiverLog).filter(
    (entry) => entry.type === type && entry.envelopeId === envelopeId,
  );
const proxied = (type, envelopeId) =>
  lines(proxyLog).filter(
    (entry) => entry.type === type && entry.envelopeId === envelopeId,
  );

console.log(`self-test ${run} against ${base}`);

// 1. Production rejects local addresses, at setup and again at delivery.
for (const url of [
  "https://127.0.0.1:3598/api/webhooks/signudoc",
  "http://127.0.0.1:3598/api/webhooks/signudoc",
  "https://localhost/api/webhooks/signudoc",
  "https://127.0.0.1/api/webhooks/signudoc",
]) {
  let refused = false;
  try {
    execFileSync(
      "npm",
      [
        "run",
        "--silent",
        "api-clients",
        "--",
        "--add-webhook",
        "--client",
        setup["firm-a"].clientId,
        "--url",
        url,
      ],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, BETTER_AUTH_SECRET: authSecret },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    refused =
      /must start with https|standard HTTPS port|private or internal network/.test(
        String(error.stderr),
      );
    console.log(
      `  add-webhook ${url} -> ${String(error.stderr).trim().split("\n").at(-1)}`,
    );
  }
  check(refused, `the operator command refuses the local webhook URL ${url}`);
}

// A local URL written straight into the database, past the command's check,
// is refused again by the delivery worker before any request is made.
const localHookId = randomUUID();
await db.query(
  `
    insert into webhook_endpoints (id, url, events, secret_encrypted, created_by, created_at, api_client_id)
    select $1, 'https://127.0.0.1/api/webhooks/signudoc', array['sent'], secret_encrypted, created_by, created_at, api_client_id
    from webhook_endpoints where id = $2
  `,
  [localHookId, setup["firm-a"].webhookId],
);
await call("POST", "/api/v1/envelopes", keyA, await body(`local-${run}`));
const localRow = await waitFor(
  "the local endpoint's delivery to be decided",
  async () =>
    (
      await db.query(
        `select status, attempts, last_error from integration_deliveries where endpoint_id = $1 and status <> 'pending'`,
        [localHookId],
      )
    ).rows[0],
  30,
);
check(
  localRow.status === "failed" &&
    localRow.attempts === 1 &&
    localRow.last_error === "That address is on a private or internal network.",
  `the delivery worker refused the local URL once, for good: ${localRow.status}, ${localRow.attempts} attempt, "${localRow.last_error}"`,
);
await db.query(`delete from webhook_endpoints where id = $1`, [localHookId]);

// 2. Make and send, with duplicate prevention.
const t = `retainer-${run}`;
const request = await body(t);
const made = await call("POST", "/api/v1/envelopes", keyA, request);
const id = made.json.id;
check(
  made.status === 201 && made.json.status === "sent",
  `firm A made and sent ${id}`,
);
const repeats = await Promise.all(
  [1, 2, 3].map(() => call("POST", "/api/v1/envelopes", keyA, request)),
);
check(
  repeats.every(
    (r) =>
      r.json.id === id &&
      (r.json.duplicate === true || r.json.inProgress === true),
  ),
  "three repeats of the same create answer the same envelope and make no other",
);
check(
  mailTo(signers(t)[0].email).length === 1,
  "the first signer got one invitation",
);

// 3. envelope.sent reaches the receiver, signed and verified.
await waitFor(
  "envelope.sent at the receiver",
  () => received("envelope.sent", id).length > 0,
  30,
);
check(
  received("envelope.sent", id)[0].verdict === "accepted" &&
    received("envelope.sent", id)[0].externalRef === `matter-${t}`,
  "the receiver verified envelope.sent with firm A's secret, carrying the externalRef",
);

// 4. Both sign; envelope.completed gets a forced 502, then the automatic retry.
for (const signer of signers(t)) await sign(signer.email);
await waitFor(
  "the forced 502",
  () => proxied("envelope.completed", id).length >= 1,
  30,
);
console.log("  waiting for the automatic retry (about 60 s)");
await waitFor(
  "the retried envelope.completed",
  () => received("envelope.completed", id).length > 0,
  150,
);
const attempts = proxied("envelope.completed", id);
const [first, second] = attempts;
check(
  attempts.length === 2 &&
    first.answered === 502 &&
    !first.forwarded &&
    second.answered === 200 &&
    second.forwarded,
  `envelope.completed: first attempt answered 502 by the proxy, retry delivered (${attempts.length} attempts)`,
);
check(
  first.delivery === second.delivery && first.payloadId === second.payloadId,
  `same delivery and event id on the retry: ${first.payloadId}`,
);
check(first.bodySha256 === second.bodySha256, "the same body on the retry");
check(
  first.signatureTimestamp !== second.signatureTimestamp &&
    first.signatureSha256 !== second.signatureSha256,
  `a fresh signature on the retry: t=${first.signatureTimestamp} then t=${second.signatureTimestamp}`,
);
check(
  Number(second.signatureTimestamp) - Number(first.signatureTimestamp) >= 55,
  `the retry came ${Number(second.signatureTimestamp) - Number(first.signatureTimestamp)} s after the first attempt`,
);
check(
  received("envelope.completed", id)[0].verdict === "accepted",
  "the receiver verified the retried envelope.completed",
);

// 5. Verified completion and the files the event links to.
const status = await call("GET", `/api/v1/envelopes/${id}`, keyA);
check(
  status.json.status === "completed" && status.json.completion,
  "status reads completed with completion hashes",
);
const payload = JSON.parse(
  JSON.parse(readFileSync(path.join(kept, `${first.payloadId}.json`), "utf8"))
    .body,
);
for (const [kind, url] of [
  ["signedPdfSha256", payload.data.documents.signedPdfUrl],
  ["certificateSha256", payload.data.documents.certificateUrl],
]) {
  const file = await call("GET", new URL(url).pathname, keyA);
  check(
    file.status === 200 &&
      sha256(file.bytes) === status.json.completion[kind] &&
      file.headers.get("x-content-sha256") === status.json.completion[kind],
    `the event's ${new URL(url).pathname.split("/").at(-1)} link serves the file matching ${kind}`,
  );
}

// 6. Replays of the accepted request.
const replay = async () => {
  const saved = JSON.parse(
    readFileSync(path.join(kept, `${first.payloadId}.json`), "utf8"),
  );
  const response = await fetch(receiverUrl, {
    body: saved.body,
    headers: {
      "content-type": "application/json",
      "x-signature": saved.signature,
    },
    method: "POST",
  });
  return (await response.json()).verdict;
};
check(
  (await replay()) === "duplicate ignored",
  "an immediate replay is recognised by its id and ignored",
);
const staleAt = Number(second.signatureTimestamp) + 301;
console.log(
  `  waiting ${Math.max(0, staleAt - Math.floor(Date.now() / 1000))} s for the signature to pass the 300 s window`,
);
while (Date.now() / 1000 < staleAt) await sleep(1000);
check(
  (await replay()) === "stale",
  "the same request replayed after 300 s is refused as stale",
);

// 7. Draft close.
const draftRef = `draft-${run}`;
const draft = await call(
  "POST",
  "/api/v1/envelopes",
  keyA,
  await body(draftRef, { send: false }),
);
const closed = await call(
  "POST",
  `/api/v1/envelopes/${draft.json.id}/void`,
  keyA,
  { reason: "Synthetic matter withdrawn" },
);
check(
  closed.status === 200 && closed.json.status === "voided",
  "the void call closed the draft",
);
await waitFor(
  "envelope.voided at the receiver",
  () => received("envelope.voided", draft.json.id).length > 0,
  30,
);
check(
  received("envelope.voided", draft.json.id)[0].verdict === "accepted",
  "the receiver verified envelope.voided for the closed draft",
);
check(
  signers(draftRef).every((s) => mailTo(s.email).length === 0),
  "nobody was emailed about the closed draft",
);

// 8. Firm isolation: firm B's envelope goes only to firm B's webhook.
const ofB = await call(
  "POST",
  "/api/v1/envelopes",
  keyB,
  await body(`firm-b-${run}`),
);
await waitFor(
  "firm B's envelope.sent at its own path",
  () => lines(proxyLog).some((e) => e.envelopeId === ofB.json.id),
  30,
);
const forB = lines(proxyLog).filter(
  (entry) => entry.envelopeId === ofB.json.id,
);
check(
  forB.every((entry) => entry.path === "/firm-b-isolation-probe"),
  "firm B's event went only to firm B's webhook path",
);
check(
  !lines(proxyLog).some(
    (entry) =>
      entry.path === "/firm-b-isolation-probe" &&
      entry.envelopeId !== ofB.json.id,
  ),
  "firm B's webhook heard nothing about firm A's envelopes",
);
check(
  (await call("GET", `/api/v1/envelopes/${id}`, keyB)).status === 404,
  "firm B's key cannot read firm A's envelope",
);
check(
  !lines(proxyLog).some(
    (entry) => entry.connect && entry.connect !== "203.0.113.10:443",
  ),
  "the proxy was asked for no other host",
);

await db.end();
console.log(`${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
process.exit(failures);
