import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import { createDraftEnvelope } from "./envelopes.ts";
import { envelopeFileRoute } from "./private-api-file-route.ts";
import { handleApiRequest } from "./private-api-route.ts";
import {
  authenticateApiKey,
  createApiClient,
  createApiEnvelope,
  findApiEnvelopeByExternalRef,
  getApiEnvelopeFile,
  getApiEnvelopeStatus,
  issueApiKey,
  nudgeApiEnvelope,
  PrivateApiError,
  revokeApiKey,
  sendApiEnvelope,
  toPrivateApiError,
  voidApiEnvelope,
  type ApiClient,
} from "./private-api.ts";
import { recordSignerConsent, submitSigningForToken } from "./signing.ts";

// The private service API (docs/private-api.md) against a real Postgres,
// with files on local disk and every email captured to a folder instead of
// sent (EMAIL_DRIVER=capture). Everything here is made up for the test:
// accounts, firms, signers and PDFs. Run with `npm run test:db`.
//
// The intents come from the request for this API: draft creation, sending,
// status, the signed PDF and audit certificate only once completion is
// verified, firm isolation and duplicate prevention.

let database: pg.Pool;
let workDir: string;
let outboxDir: string;
let storageDir: string;
const createdUsers: string[] = [];
let firmA: { client: ApiClient; key: string };
let firmB: { client: ApiClient; key: string };

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-private-api-"));
  outboxDir = path.join(workDir, "outbox");
  storageDir = path.join(workDir, "storage");
  Object.assign(process.env, {
    APP_URL: "https://sign.example.test",
    EMAIL_CAPTURE_DIR: outboxDir,
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: storageDir,
  });
  database = await openTestDatabase();
  // Rate limits, settings and invitation emails read the shared pool.
  globalThis.__signudocPgPool = database;
  firmA = await makeFirm("Alder & Birch LLP");
  firmB = await makeFirm("Cedar Legal Group");
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

async function makeFirm(name: string) {
  const userId = randomUUID();
  const email = `${userId}@firm.example.test`;

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, "emailVerified", role) values ($1, $2, $3, true, 'user')`,
    [userId, `${name} sender`, email],
  );

  const made = await createApiClient({ name, userEmail: email }, database);
  const client = await authenticateApiKey(`Bearer ${made.key}`, database);

  assert.ok(client);
  return { client, key: made.key };
}

async function syntheticPdf(text: string) {
  const document = await PDFDocument.create();
  const page = document.addPage([612, 792]);

  page.drawText(text, {
    font: await document.embedFont(StandardFonts.Helvetica),
    size: 14,
    x: 72,
    y: 700,
  });

  return Buffer.from(await document.save()).toString("base64");
}

function signers(tag: string) {
  return [
    { email: `riley-${tag}@signer.example.test`, name: "Riley Example" },
    { email: `casey-${tag}@signer.example.test`, name: "Casey Example" },
  ];
}

const twoSignatureFields = [1, 2].map((signer) => ({
  height: 0.05,
  page: 1,
  signer,
  type: "signature" as const,
  width: 0.3,
  x: 0.1,
  y: signer * 0.2,
}));

async function createRequest(tag: string, overrides: object = {}) {
  return {
    externalRef: `matter-${tag}`,
    fields: twoSignatureFields,
    pdfBase64: await syntheticPdf(`Synthetic retainer ${tag}`),
    permittedUseConfirmed: true,
    signers: signers(tag),
    title: `Retainer ${tag}`,
    ...overrides,
  };
}

/** Every captured email addressed to this address, oldest first. */
async function outboxFor(address: string) {
  const files = (await readdir(outboxDir).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort();
  const messages: string[] = [];

  for (const file of files) {
    const text = await readFile(path.join(outboxDir, file), "utf8");
    const to = (JSON.parse(text) as { to: string | string[] }).to;

    if ([to].flat().includes(address)) {
      messages.push(text);
    }
  }

  return messages;
}

async function envelopeRows(clientId: string, externalRef: string) {
  const result = await database.query(
    `select id from envelopes where api_client_id = $1 and external_ref = $2`,
    [clientId, externalRef],
  );

  return result.rows.length;
}

function tag() {
  return randomUUID().slice(0, 8);
}

async function signFromInvitation(email: string) {
  const invitation = (await outboxFor(email)).at(-1);
  const token = invitation && /\/sign\/([A-Za-z0-9_-]+)/.exec(invitation)?.[1];

  assert.ok(token, `an invitation with a signing link reached ${email}`);

  const field = await database.query<{ id: string }>(
    `
      select f.id from fields f join signers s on s.id = f.signer_id
      where s.email = $1 and f.type = 'signature'
    `,
    [email],
  );

  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  await submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: field.rows[0]!.id,
          inputMethod: "typed",
          type: "signature",
          value: "Signed Example",
        },
      ],
    },
    { database },
  );
}

/** The call fails with the status the API would answer for its error. */
async function rejectsWith(promise: Promise<unknown>, statusCode: number) {
  await assert.rejects(promise, (error: unknown) => {
    const answered = toPrivateApiError(error);

    assert.ok(answered, String(error));
    assert.equal(answered.statusCode, statusCode, answered.message);
    return true;
  });
}

test("create sends the envelope and emails only the first signer", async () => {
  const t = tag();
  const result = await createApiEnvelope(firmA.client, await createRequest(t), {
    database,
  });

  assert.equal(result.created, true);
  assert.equal(result.envelope.status, "sent");
  assert.equal(result.envelope.externalRef, `matter-${t}`);
  assert.deepEqual(
    result.envelope.signers.map((signer) => [signer.order, signer.status]),
    [
      [1, "notified"],
      [2, "pending"],
    ],
  );
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 1);
  assert.equal((await outboxFor(signers(t)[1]!.email)).length, 0);
});

test("a create that asks to send without fields, or with a bad body, makes nothing", async () => {
  const t = tag();

  await rejectsWith(
    createApiEnvelope(firmA.client, await createRequest(t, { fields: [] }), {
      database,
    }),
    400,
  );
  await rejectsWith(
    createApiEnvelope(
      firmA.client,
      await createRequest(t, { pdfBase64: "not a pdf!" }),
      { database },
    ),
    400,
  );
  await rejectsWith(
    createApiEnvelope(
      firmA.client,
      await createRequest(t, { permittedUseConfirmed: false }),
      { database },
    ),
    400,
  );
  assert.equal(await envelopeRows(firmA.client.id, `matter-${t}`), 0);
});

test("a create whose signers or fields cannot be saved leaves no draft holding its reference", async () => {
  const t = tag();

  await rejectsWith(
    createApiEnvelope(
      firmA.client,
      await createRequest(t, {
        send: false,
        signers: [
          { email: "not an address", name: "Riley Example" },
          signers(t)[1],
        ],
      }),
      { database },
    ),
    400,
  );
  await rejectsWith(
    createApiEnvelope(
      firmA.client,
      await createRequest(t, {
        fields: [{ ...twoSignatureFields[0]!, signer: 3 }],
        send: false,
      }),
      { database },
    ),
    400,
  );
  assert.equal(await envelopeRows(firmA.client.id, `matter-${t}`), 0);

  const corrected = await createApiEnvelope(
    firmA.client,
    await createRequest(t, { send: false }),
    { database },
  );

  assert.equal(corrected.created, true);
  assert.deepEqual(
    corrected.envelope.signers.map((signer) => signer.email),
    signers(t).map((signer) => signer.email),
  );
});

test("a draft is made without email and sent once by the send call", async () => {
  const t = tag();
  const draft = await createApiEnvelope(
    firmA.client,
    await createRequest(t, { send: false }),
    { database },
  );

  assert.equal(draft.envelope.status, "draft");
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 0);

  const sent = await sendApiEnvelope(
    firmA.client,
    draft.envelope.id,
    { permittedUseConfirmed: true },
    database,
  );

  assert.equal(sent.status, "sent");
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 1);

  await rejectsWith(
    sendApiEnvelope(
      firmA.client,
      draft.envelope.id,
      { permittedUseConfirmed: true },
      database,
    ),
    409,
  );
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 1);
});

test("repeating a create returns the same envelope and emails nobody again", async () => {
  const t = tag();
  const request = await createRequest(t);
  const first = await createApiEnvelope(firmA.client, request, { database });
  const repeat = await createApiEnvelope(firmA.client, request, { database });

  assert.equal(repeat.created, false);
  assert.equal(repeat.envelope.id, first.envelope.id);
  assert.equal(await envelopeRows(firmA.client.id, `matter-${t}`), 1);
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 1);
  assert.equal(
    (await findApiEnvelopeByExternalRef(firmA.client, `matter-${t}`, database))
      .id,
    first.envelope.id,
  );
});

test("identical creates at the same moment make one envelope and one invitation", async () => {
  const t = tag();
  const request = await createRequest(t);
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      createApiEnvelope(firmA.client, request, { database }),
    ),
  );
  const ids = new Set<string>();

  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      ids.add(outcome.value.envelope.id);
    } else {
      // A repeat that arrives while the first is still sending is told so,
      // with the envelope's id, and can ask again.
      assert.ok(outcome.reason instanceof PrivateApiError);
      assert.equal(outcome.reason.statusCode, 409);
      assert.equal(outcome.reason.details.inProgress, true);
      ids.add(outcome.reason.details.id as string);
    }
  }

  assert.equal(ids.size, 1);
  assert.equal(await envelopeRows(firmA.client.id, `matter-${t}`), 1);
  assert.equal((await outboxFor(signers(t)[0]!.email)).length, 1);
  assert.equal(
    (await createApiEnvelope(firmA.client, request, { database })).envelope
      .status,
    "sent",
  );
});

test("the same externalRef with a different document is refused", async () => {
  const t = tag();

  await createApiEnvelope(firmA.client, await createRequest(t), { database });
  await rejectsWith(
    createApiEnvelope(
      firmA.client,
      await createRequest(t, { pdfBase64: await syntheticPdf("Other") }),
      { database },
    ),
    409,
  );
  assert.equal(await envelopeRows(firmA.client.id, `matter-${t}`), 1);
});

test("another firm's envelope is not found by any call", async () => {
  const t = tag();
  const request = await createRequest(t);
  const ofA = await createApiEnvelope(firmA.client, request, { database });
  const id = ofA.envelope.id;

  await rejectsWith(getApiEnvelopeStatus(firmB.client, id, database), 404);
  await rejectsWith(
    findApiEnvelopeByExternalRef(firmB.client, `matter-${t}`, database),
    404,
  );
  await rejectsWith(
    sendApiEnvelope(
      firmB.client,
      id,
      { permittedUseConfirmed: true },
      database,
    ),
    404,
  );
  await rejectsWith(nudgeApiEnvelope(firmB.client, id, database), 404);
  await rejectsWith(voidApiEnvelope(firmB.client, id, null, database), 404);
  await rejectsWith(
    getApiEnvelopeFile(firmB.client, id, "signed-pdf", { database }),
    404,
  );

  // Firm B's own envelope under the same reference is a separate one.
  const ofB = await createApiEnvelope(firmB.client, request, { database });

  assert.equal(ofB.created, true);
  assert.notEqual(ofB.envelope.id, id);
  assert.equal(
    (await getApiEnvelopeStatus(firmA.client, id, database)).status,
    "sent",
  );
});

test("an envelope the firm's account made in the browser is not reachable with the key", async () => {
  const pdf = Buffer.from(await syntheticPdf("Browser draft"), "base64");
  const browserDraft = await createDraftEnvelope(
    firmA.client.userId,
    {
      sourcePdf: { body: pdf, filename: "browser.pdf" },
      title: "Browser draft",
    },
    { database },
  );

  await rejectsWith(
    getApiEnvelopeStatus(firmA.client, browserDraft.envelope.id, database),
    404,
  );
});

test("a revoked or unknown key is refused", async () => {
  const extra = await issueApiKey(firmA.client.id, database);

  assert.ok(await authenticateApiKey(`Bearer ${extra.key}`, database));
  assert.equal(await revokeApiKey(extra.id, database), true);
  assert.equal(await authenticateApiKey(`Bearer ${extra.key}`, database), null);
  assert.equal(
    await authenticateApiKey(`Bearer sdk_${"x".repeat(43)}`, database),
    null,
  );
  assert.equal(await authenticateApiKey(null, database), null);

  const t = tag();
  const answer = await handleApiRequest(
    new Request("https://sign.example.test/api/v1/envelopes/x", {
      headers: {
        authorization: `Bearer ${extra.key}`,
        // Bad-key attempts are counted per address in the database for ten
        // minutes, so each run calls from an address of its own.
        "x-forwarded-for": `2001:db8::${t.slice(0, 4)}:${t.slice(4)}`,
      },
    }),
    "test",
    () => Promise.reject(new Error("must not run")),
  );

  assert.equal(answer.status, 401);
});

test("the signed PDF and certificate are served only once every signer signed, and only as sealed", async () => {
  const t = tag();
  const made = await createApiEnvelope(firmA.client, await createRequest(t), {
    database,
  });
  const id = made.envelope.id;

  await rejectsWith(
    getApiEnvelopeFile(firmA.client, id, "signed-pdf", { database }),
    409,
  );
  await rejectsWith(
    getApiEnvelopeFile(firmA.client, id, "certificate", { database }),
    409,
  );

  await signFromInvitation(signers(t)[0]!.email);

  const halfway = await getApiEnvelopeStatus(firmA.client, id, database);

  assert.equal(halfway.status, "sent");
  assert.equal(halfway.completion, null);
  assert.deepEqual(
    halfway.signers.map((signer) => signer.status),
    ["signed", "notified"],
  );
  await rejectsWith(
    getApiEnvelopeFile(firmA.client, id, "signed-pdf", { database }),
    409,
  );

  await signFromInvitation(signers(t)[1]!.email);

  const finished = await getApiEnvelopeStatus(firmA.client, id, database);
  const recorded = await database.query<{
    evidence_sha256: string;
    signed_pdf_sha256: string;
  }>(`select signed_pdf_sha256, evidence_sha256 from envelopes where id = $1`, [
    id,
  ]);

  assert.equal(finished.status, "completed");
  assert.deepEqual(finished.completion, {
    certificateSha256: recorded.rows[0]!.evidence_sha256,
    signedPdfSha256: recorded.rows[0]!.signed_pdf_sha256,
  });

  const route = envelopeFileRoute("signed-pdf");
  const answer = await route(
    new Request(`https://sign.example.test/api/v1/envelopes/${id}/signed-pdf`, {
      headers: { authorization: `Bearer ${firmA.key}` },
    }),
    { params: Promise.resolve({ id }) },
  );
  const signedPdf = Buffer.from(await answer.arrayBuffer());

  assert.equal(answer.status, 200);
  assert.equal(signedPdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(
    createHash("sha256").update(signedPdf).digest("hex"),
    recorded.rows[0]!.signed_pdf_sha256,
  );
  assert.equal(
    answer.headers.get("x-content-sha256"),
    recorded.rows[0]!.signed_pdf_sha256,
  );

  const certificate = await getApiEnvelopeFile(
    firmA.client,
    id,
    "certificate",
    {
      database,
    },
  );

  assert.equal(
    createHash("sha256").update(certificate.body).digest("hex"),
    recorded.rows[0]!.evidence_sha256,
  );

  // A stored file changed after sealing is refused, not served.
  const stored = await database.query<{ signed_pdf_key: string }>(
    `select signed_pdf_key from envelopes where id = $1`,
    [id],
  );

  await writeFile(
    path.join(storageDir, stored.rows[0]!.signed_pdf_key),
    Buffer.concat([signedPdf, Buffer.from("\n% altered\n")]),
  );
  await rejectsWith(
    getApiEnvelopeFile(firmA.client, id, "signed-pdf", { database }),
    500,
  );
});

test("nudge reminds the current signer, and void ends a sent envelope", async () => {
  const t = tag();
  const made = await createApiEnvelope(firmA.client, await createRequest(t), {
    database,
  });
  const first = signers(t)[0]!.email;

  await nudgeApiEnvelope(firmA.client, made.envelope.id, database);
  assert.equal((await outboxFor(first)).length, 2);

  const voided = await voidApiEnvelope(
    firmA.client,
    made.envelope.id,
    "Sent in error",
    database,
  );

  assert.equal(voided.status, "voided");
});
