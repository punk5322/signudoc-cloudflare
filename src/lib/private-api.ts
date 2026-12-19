import { createHash, randomBytes, randomUUID } from "node:crypto";

import { z } from "zod";

import {
  createDraftEnvelope,
  deleteDraftEnvelope,
  EnvelopeMutationError,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "./envelopes.ts";
import { getDb, queryOne, type DbPool } from "./db/connection.ts";
import { isWebhookEvent, WEBHOOK_EVENTS } from "./integrations/queue.ts";
import {
  checkWebhookTarget,
  type ResolveAddresses,
} from "./integrations/webhook-url.ts";
import {
  createWebhookEndpoint,
  MAX_ENDPOINTS,
} from "./integrations/webhooks.ts";
import { ReminderMutationError, sendManualEnvelopeNudge } from "./reminders.ts";
import { envelopeTitleSchema } from "./schemas/common.ts";
import { sendEnvelopeOptionsSchema } from "./schemas/envelope.ts";
import { DocumentImportError } from "./services/document-import.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { StorageObjectNotFoundError } from "./services/storage/types.ts";
import { fieldTypes, MAX_SIGNERS_PER_ENVELOPE } from "./types/domain.ts";
import { resolveAppUrl } from "./utils/env.ts";

// The private service API (docs/private-api.md): a firm's own system makes,
// sends and follows envelopes with a key instead of a signed-in browser.
//
// Firm isolation: a key belongs to one firm (api_clients), and every call
// finds an envelope by its id and that firm together, so another firm's
// envelope, or one made in the browser, is "not found" whatever its id.
// The envelope functions underneath are the browser's own, called as the
// firm's sender account, so drafts, sending, sealing and email behave the
// same either way.

export const API_KEY_PREFIX = "sdk_";
/** Long enough to set up and send a large draft; short enough that a lease left by a request that died soon frees the draft. */
const LEASE_SECONDS = 120;
const MAX_FIELDS = 500;

export class PrivateApiError extends Error {
  readonly statusCode: number;
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PrivateApiError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

export type ApiClient = {
  id: string;
  keyId: string;
  name: string;
  senderEmail: string;
  senderName: string;
  userId: string;
};

type ApiEnvelopeRow = {
  apiLeaseUntil: number | null;
  completedAt: number | null;
  createdAt: number;
  declinedAt: number | null;
  evidenceKey: string | null;
  evidenceSha256: string | null;
  expiresAt: number | null;
  externalRef: string;
  id: string;
  sentAt: number | null;
  signedPdfKey: string | null;
  signedPdfSha256: string | null;
  sourcePdfHash: string;
  status: string;
  title: string;
  voidedAt: number | null;
};

type ApiSignerRow = {
  declinedAt: number | null;
  email: string;
  name: string;
  order: number;
  signedAt: number | null;
  status: string;
};

function hashApiKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Firms and keys

/** A new key. Only its hash is stored; the key is shown to its maker once. */
export async function issueApiKey(
  clientId: string,
  database: DbPool = getDb(),
): Promise<{ id: string; key: string }> {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const id = randomUUID();

  await database.query(
    `
      INSERT INTO api_keys (id, client_id, key_hash, key_prefix, created_at)
      VALUES ($1, $2, $3, $4, $5)
    `,
    [id, clientId, hashApiKey(key), key.slice(0, 10), unixNow()],
  );

  return { id, key };
}

/**
 * A firm, bound to the sender account whose name its envelopes go out under,
 * and its first key. The account must already exist and serve no other firm.
 */
export async function createApiClient(
  input: { name: string; userEmail: string },
  database: DbPool = getDb(),
): Promise<{ clientId: string; key: string; keyId: string }> {
  const name = input.name.trim();

  if (!name) {
    throw new PrivateApiError("Give the firm a name.", 400);
  }

  const user = await queryOne<{ id: string }>(
    database,
    `SELECT id FROM public."user" WHERE lower(email) = lower($1)`,
    [input.userEmail.trim()],
  );

  if (!user) {
    throw new PrivateApiError(
      "No account has that email address. Make the firm's sender account first.",
      404,
    );
  }

  const clientId = randomUUID();
  const inserted = await database.query(
    `
      INSERT INTO api_clients (id, name, user_id, created_at)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id) DO NOTHING
    `,
    [clientId, name, user.id, unixNow()],
  );

  if (inserted.rowCount !== 1) {
    throw new PrivateApiError(
      "That account already serves a firm. Each firm needs its own sender account.",
      409,
    );
  }

  const issued = await issueApiKey(clientId, database);

  return { clientId, key: issued.key, keyId: issued.id };
}

export async function revokeApiKey(
  keyId: string,
  database: DbPool = getDb(),
): Promise<boolean> {
  const result = await database.query(
    `UPDATE api_keys SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`,
    [keyId, unixNow()],
  );

  return result.rowCount === 1;
}

// ---------------------------------------------------------------------------
// A firm's webhook endpoints

/** Per firm, as Settings allows per site. */
export const MAX_CLIENT_WEBHOOKS = MAX_ENDPOINTS;

/**
 * Adds a webhook endpoint that is sent only the events of the envelopes
 * this firm made through the API. The URL passes the same check as one
 * added in Settings, and the secret is returned once, here.
 */
export async function addApiClientWebhook(
  input: { clientId: string; events: readonly string[]; url: string },
  database: DbPool = getDb(),
  { resolve }: { resolve?: ResolveAddresses } = {},
): Promise<{ id: string; secret: string }> {
  const events = [...new Set(input.events)];

  if (events.length === 0 || !events.every(isWebhookEvent)) {
    throw new PrivateApiError(
      `Pick events from: ${WEBHOOK_EVENTS.join(", ")}.`,
      400,
    );
  }

  const problem = await checkWebhookTarget(input.url, { resolve });

  if (problem) {
    throw new PrivateApiError(problem, 400);
  }

  const client = await queryOne<{ count: string }>(
    database,
    `SELECT (SELECT count(*) FROM webhook_endpoints WHERE api_client_id = c.id) AS count FROM api_clients c WHERE c.id = $1`,
    [input.clientId],
  );

  if (!client) {
    throw new PrivateApiError("No firm has that client id.", 404);
  }

  if (Number(client.count) >= MAX_CLIENT_WEBHOOKS) {
    throw new PrivateApiError(
      `A firm can have up to ${String(MAX_CLIENT_WEBHOOKS)} webhooks.`,
      409,
    );
  }

  return createWebhookEndpoint(
    {
      apiClientId: input.clientId,
      createdBy: null,
      events,
      url: input.url,
    },
    database,
  );
}

export async function removeApiClientWebhook(
  endpointId: string,
  database: DbPool = getDb(),
): Promise<boolean> {
  const result = await database.query(
    `DELETE FROM webhook_endpoints WHERE id = $1 AND api_client_id IS NOT NULL`,
    [endpointId],
  );

  return result.rowCount === 1;
}

/** The firm a request's `Authorization: Bearer <key>` belongs to, or null. */
export async function authenticateApiKey(
  authorization: string | null,
  database: DbPool = getDb(),
): Promise<ApiClient | null> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "");
  const key = match?.[1];

  if (!key?.startsWith(API_KEY_PREFIX) || key.length > 200) {
    return null;
  }

  const client = await queryOne<ApiClient>(
    database,
    `
      SELECT
        c.id,
        k.id AS "keyId",
        c.name,
        u.email AS "senderEmail",
        u.name AS "senderName",
        u.id AS "userId"
      FROM api_keys k
      JOIN api_clients c ON c.id = k.client_id
      JOIN public."user" u ON u.id = c.user_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL
    `,
    [hashApiKey(key)],
  );

  if (!client) {
    return null;
  }

  await database.query(`UPDATE api_keys SET last_used_at = $2 WHERE id = $1`, [
    client.keyId,
    unixNow(),
  ]);

  return {
    ...client,
    senderName: client.senderName.trim() || client.senderEmail,
  };
}

// ---------------------------------------------------------------------------
// Reading a firm's envelopes

const ENVELOPE_COLUMNS = `
  id,
  external_ref AS "externalRef",
  title,
  status,
  source_pdf_hash AS "sourcePdfHash",
  signed_pdf_key AS "signedPdfKey",
  signed_pdf_sha256 AS "signedPdfSha256",
  evidence_key AS "evidenceKey",
  evidence_sha256 AS "evidenceSha256",
  api_lease_until AS "apiLeaseUntil",
  created_at AS "createdAt",
  sent_at AS "sentAt",
  completed_at AS "completedAt",
  declined_at AS "declinedAt",
  voided_at AS "voidedAt",
  expires_at AS "expiresAt"
`;

async function findClientEnvelope(
  client: ApiClient,
  envelopeId: string,
  database: DbPool,
): Promise<ApiEnvelopeRow> {
  const envelope = z.string().uuid().safeParse(envelopeId).success
    ? await queryOne<ApiEnvelopeRow>(
        database,
        `
          SELECT ${ENVELOPE_COLUMNS} FROM envelopes
          WHERE id = $1 AND api_client_id = $2 AND user_id = $3
        `,
        [envelopeId, client.id, client.userId],
      )
    : null;

  if (!envelope) {
    throw new PrivateApiError("Envelope not found.", 404);
  }

  return envelope;
}

async function findByExternalRef(
  client: ApiClient,
  externalRef: string,
  database: DbPool,
) {
  return queryOne<ApiEnvelopeRow>(
    database,
    `
      SELECT ${ENVELOPE_COLUMNS} FROM envelopes
      WHERE api_client_id = $1 AND external_ref = $2 AND user_id = $3
    `,
    [client.id, externalRef, client.userId],
  );
}

async function listSigners(envelopeId: string, database: DbPool) {
  const result = await database.query<ApiSignerRow>(
    `
      SELECT
        name,
        email,
        sign_order AS "order",
        status,
        signed_at AS "signedAt",
        declined_at AS "declinedAt"
      FROM signers
      WHERE envelope_id = $1
      ORDER BY sign_order
    `,
    [envelopeId],
  );

  return result.rows;
}

/**
 * Finished means sealed and every signer signed, with the fingerprints of
 * both files recorded when they were sealed. Anything less is not finished,
 * whatever the status column says.
 */
function isVerifiedComplete(envelope: ApiEnvelopeRow, signers: ApiSignerRow[]) {
  return (
    envelope.status === "completed" &&
    envelope.completedAt !== null &&
    envelope.signedPdfSha256 !== null &&
    envelope.evidenceSha256 !== null &&
    signers.length > 0 &&
    signers.every((signer) => signer.status === "signed")
  );
}

export type ApiEnvelopeStatus = {
  completedAt: number | null;
  completion: { certificateSha256: string; signedPdfSha256: string } | null;
  createdAt: number;
  declinedAt: number | null;
  expiresAt: number | null;
  externalRef: string;
  id: string;
  sentAt: number | null;
  signers: ApiSignerRow[];
  status: string;
  title: string;
  url: string | null;
  voidedAt: number | null;
};

async function describe(
  envelope: ApiEnvelopeRow,
  database: DbPool,
): Promise<ApiEnvelopeStatus> {
  const signers = await listSigners(envelope.id, database);
  const appUrl = resolveAppUrl();

  return {
    completedAt: envelope.completedAt,
    completion: isVerifiedComplete(envelope, signers)
      ? {
          certificateSha256: envelope.evidenceSha256!,
          signedPdfSha256: envelope.signedPdfSha256!,
        }
      : null,
    createdAt: envelope.createdAt,
    declinedAt: envelope.declinedAt,
    expiresAt: envelope.expiresAt,
    externalRef: envelope.externalRef,
    id: envelope.id,
    sentAt: envelope.sentAt,
    signers,
    status: envelope.status,
    title: envelope.title,
    url: appUrl ? `${appUrl}/envelopes/${envelope.id}` : null,
    voidedAt: envelope.voidedAt,
  };
}

export async function getApiEnvelopeStatus(
  client: ApiClient,
  envelopeId: string,
  database: DbPool = getDb(),
) {
  return describe(
    await findClientEnvelope(client, envelopeId, database),
    database,
  );
}

export async function findApiEnvelopeByExternalRef(
  client: ApiClient,
  externalRef: string,
  database: DbPool = getDb(),
) {
  const envelope = await findByExternalRef(client, externalRef, database);

  if (!envelope) {
    throw new PrivateApiError("Envelope not found.", 404);
  }

  return describe(envelope, database);
}

// ---------------------------------------------------------------------------
// The lease: one request at a time sets up or sends a firm's draft

/** The lease's end, which identifies it, or null when another request holds one. */
export async function takeLease(envelopeId: string, database: DbPool) {
  const now = unixNow();
  const leaseUntil = now + LEASE_SECONDS;
  const result = await database.query(
    `
      UPDATE envelopes SET api_lease_until = $2
      WHERE id = $1
        AND status = 'draft'
        AND (api_lease_until IS NULL OR api_lease_until < $3)
    `,
    [envelopeId, leaseUntil, now],
  );

  return result.rowCount === 1 ? leaseUntil : null;
}

/**
 * Ends this request's lease only. A request that outlived its lease (a slow
 * call whose caller gave up and asked again) must not end the lease of the
 * request that took over; that one's lease has a later end, since a lease is
 * taken only once the last one has run out.
 */
export async function releaseLease(
  envelopeId: string,
  leaseUntil: number,
  database: DbPool,
) {
  await database.query(
    `UPDATE envelopes SET api_lease_until = NULL WHERE id = $1 AND api_lease_until = $2`,
    [envelopeId, leaseUntil],
  );
}

function inProgress(envelopeId: string) {
  return new PrivateApiError(
    "Another request for this envelope is still being handled. Try again in a moment.",
    409,
    { id: envelopeId, inProgress: true },
  );
}

// ---------------------------------------------------------------------------
// Making and sending

const apiSignerSchema = z.object({
  email: z.string(),
  name: z.string(),
  order: z.number().int().positive().optional(),
});

/** A field as the API takes it: the signer by their order, the rest as the editor stores it (0-1 from the page's top-left). */
const apiFieldSchema = z.object({
  groupId: z.string().optional(),
  height: z.number(),
  label: z.string().optional(),
  options: z.array(z.string()).optional(),
  page: z.number().int().positive(),
  required: z.boolean().optional(),
  signer: z.number().int().positive(),
  type: z.enum(fieldTypes),
  width: z.number(),
  x: z.number(),
  y: z.number(),
});

const sendOptionsShape = {
  expiresInDays: z.number().optional(),
  permittedUseConfirmed: z.boolean().optional(),
  reminderIntervalDays: z.number().nullable().optional(),
};

export const createEnvelopeRequestSchema = z.object({
  aiFields: z.boolean().optional(),
  externalRef: z.string().trim().min(1).max(200),
  fields: z.array(apiFieldSchema).max(MAX_FIELDS).optional(),
  pdfBase64: z.string().min(1),
  send: z.boolean().default(true),
  signers: z.array(apiSignerSchema).min(1).max(MAX_SIGNERS_PER_ENVELOPE),
  title: envelopeTitleSchema,
  ...sendOptionsShape,
});

export const sendEnvelopeRequestSchema = z.object(sendOptionsShape);

type SendOptions = z.infer<typeof sendEnvelopeRequestSchema>;

function parseSendOptions(input: SendOptions) {
  if (input.permittedUseConfirmed !== true) {
    throw new PrivateApiError(
      "Set permittedUseConfirmed to true to confirm this is an ordinary business agreement.",
      400,
    );
  }

  const options = sendEnvelopeOptionsSchema.safeParse({
    expiresInDays: input.expiresInDays,
    reminderIntervalDays: input.reminderIntervalDays ?? undefined,
  });

  if (!options.success) {
    throw new PrivateApiError(
      "Choose a deadline between 1 and 365 days and reminders between 1 and 30 days apart.",
      400,
    );
  }

  return options.data;
}

function decodePdf(pdfBase64: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64)) {
    throw new PrivateApiError("pdfBase64 is not base64.", 400);
  }

  return new Uint8Array(Buffer.from(pdfBase64, "base64"));
}

async function sendAsClient(
  client: ApiClient,
  envelopeId: string,
  options: ReturnType<typeof parseSendOptions>,
  database: DbPool,
) {
  await sendDraftEnvelope(
    client.userId,
    envelopeId,
    {
      expiresInDays: options.expiresInDays,
      reminderIntervalDays: options.reminderIntervalDays,
      senderEmail: client.senderEmail,
      senderName: client.senderName,
      signatureLevel: "simple",
    },
    { database },
  );
}

async function setParties(
  client: ApiClient,
  envelopeId: string,
  request: z.infer<typeof createEnvelopeRequestSchema>,
  database: DbPool,
) {
  const saved = await replaceDraftEnvelopeSigners(
    client.userId,
    envelopeId,
    {
      signers: request.signers.map((signer, index) => ({
        email: signer.email,
        name: signer.name,
        signOrder: signer.order ?? index + 1,
      })),
    },
    database,
  );
  const signerIdByOrder = new Map(
    saved.signers.map((signer) => [signer.signOrder, signer.id] as const),
  );

  await replaceDraftEnvelopeFields(
    client.userId,
    envelopeId,
    {
      fields: (request.fields ?? []).map(({ signer, ...field }) => {
        const signerId = signerIdByOrder.get(signer);

        if (!signerId) {
          throw new PrivateApiError(
            `A field names signer ${String(signer)}, who is not on this envelope.`,
            400,
          );
        }

        return { ...field, signerId };
      }),
    },
    database,
  );
}

export type CreateEnvelopeResult = {
  created: boolean;
  envelope: ApiEnvelopeStatus;
};

/**
 * Makes a firm's envelope, and sends it unless `send` is false. The firm's
 * externalRef makes this safe to repeat: a repeat answers the envelope the
 * first request made and emails nobody again, a repeat of one whose sending
 * failed tries the sending again, and the same reference with a different
 * document is refused.
 */
export async function createApiEnvelope(
  client: ApiClient,
  input: unknown,
  {
    database = getDb(),
    storageService,
  }: { database?: DbPool; storageService?: StorageService } = {},
): Promise<CreateEnvelopeResult> {
  const parsed = createEnvelopeRequestSchema.safeParse(input);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];

    throw new PrivateApiError(
      `Invalid request${issue?.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue?.message ?? "check the body"}.`,
      400,
    );
  }

  const request = parsed.data;

  if (request.aiFields) {
    throw new PrivateApiError(
      "aiFields is not available through this API. Pass fields, or create with send set to false and place them in SignuDoc at the envelope's url.",
      400,
    );
  }

  if (request.send && !request.fields?.length) {
    throw new PrivateApiError(
      "Pass fields to send, or set send to false to make a draft.",
      400,
    );
  }

  const signerOrders = new Set(
    request.signers.map((signer, index) => signer.order ?? index + 1),
  );
  const strayField = request.fields?.find(
    (field) => !signerOrders.has(field.signer),
  );

  if (strayField) {
    throw new PrivateApiError(
      `A field names signer ${String(strayField.signer)}, who is not on this envelope.`,
      400,
    );
  }

  const sendOptions = request.send ? parseSendOptions(request) : null;
  const pdf = decodePdf(request.pdfBase64);
  const pdfHash = createHash("sha256").update(pdf).digest("hex");
  let envelope = await findByExternalRef(client, request.externalRef, database);
  let created = false;
  const createdLease = unixNow() + LEASE_SECONDS;

  if (!envelope) {
    try {
      const draft = await createDraftEnvelope(
        client.userId,
        {
          apiOrigin: {
            clientId: client.id,
            externalRef: request.externalRef,
            leaseUntil: createdLease,
          },
          sourcePdf: {
            body: pdf,
            contentType: "application/pdf",
            filename: `${request.title}.pdf`,
          },
          title: request.title,
        },
        {
          database,
          storageService: storageService ?? createStorageService(),
        },
      );

      created = true;
      envelope = await findClientEnvelope(client, draft.envelope.id, database);
    } catch (error) {
      if (error instanceof DocumentImportError) {
        throw new PrivateApiError(error.message, 400);
      }

      // Another request with the same reference made its row first.
      if (!isExternalRefConflict(error)) {
        throw error;
      }

      envelope = await findByExternalRef(client, request.externalRef, database);

      if (!envelope) {
        throw error;
      }
    }
  }

  if (envelope.sourcePdfHash !== pdfHash) {
    throw new PrivateApiError(
      "This externalRef already names an envelope with a different document.",
      409,
      { id: envelope.id },
    );
  }

  // A repeat of a request that already did its work, or asked for a draft.
  if (!created && (envelope.status !== "draft" || !sendOptions)) {
    return { created, envelope: await describe(envelope, database) };
  }

  const lease = created ? createdLease : await takeLease(envelope.id, database);

  if (lease === null) {
    throw inProgress(envelope.id);
  }

  try {
    try {
      await setParties(client, envelope.id, request, database);
    } catch (error) {
      // A draft this call just made with signers or fields it could not
      // save would hold the reference empty, and a corrected repeat with
      // send set to false would then answer it as done. It goes instead.
      if (created) {
        await deleteDraftEnvelope(client.userId, envelope.id, {
          database,
          storageService: storageService ?? createStorageService(),
        });
      }

      throw error;
    }

    if (sendOptions) {
      await sendAsClient(client, envelope.id, sendOptions, database);
    }
  } finally {
    await releaseLease(envelope.id, lease, database);
  }

  return {
    created,
    envelope: await getApiEnvelopeStatus(client, envelope.id, database),
  };
}

function isExternalRefConflict(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505" &&
    (error as { constraint?: unknown }).constraint ===
      "idx_envelopes_api_client_external_ref"
  );
}

/** Sends a draft the firm made with send set to false. */
export async function sendApiEnvelope(
  client: ApiClient,
  envelopeId: string,
  input: unknown,
  database: DbPool = getDb(),
) {
  const parsed = sendEnvelopeRequestSchema.safeParse(input ?? {});

  if (!parsed.success) {
    throw new PrivateApiError("Invalid request.", 400);
  }

  const options = parseSendOptions(parsed.data);
  const envelope = await findClientEnvelope(client, envelopeId, database);

  if (envelope.status !== "draft") {
    throw new PrivateApiError("Only a draft can be sent.", 409, {
      status: envelope.status,
    });
  }

  const lease = await takeLease(envelope.id, database);

  if (lease === null) {
    throw inProgress(envelope.id);
  }

  try {
    await sendAsClient(client, envelope.id, options, database);
  } finally {
    await releaseLease(envelope.id, lease, database);
  }

  return getApiEnvelopeStatus(client, envelope.id, database);
}

export async function nudgeApiEnvelope(
  client: ApiClient,
  envelopeId: string,
  database: DbPool = getDb(),
) {
  const envelope = await findClientEnvelope(client, envelopeId, database);

  await sendManualEnvelopeNudge(
    client.userId,
    envelope.id,
    { senderEmail: client.senderEmail, senderName: client.senderName },
    { database },
  );

  return getApiEnvelopeStatus(client, envelope.id, database);
}

export async function voidApiEnvelope(
  client: ApiClient,
  envelopeId: string,
  reason: string | null,
  database: DbPool = getDb(),
) {
  const envelope = await findClientEnvelope(client, envelopeId, database);
  const voidIt = () =>
    voidSentEnvelope(
      client.userId,
      envelope.id,
      {
        reason,
        senderEmail: client.senderEmail,
        senderName: client.senderName,
      },
      { database, includeDraft: true },
    );

  if (envelope.status === "draft") {
    // Taken so a create or send call still setting this draft up finishes
    // before it is closed, rather than sending it after.
    const lease = await takeLease(envelope.id, database);

    if (lease === null) {
      throw inProgress(envelope.id);
    }

    try {
      await voidIt();
    } finally {
      await releaseLease(envelope.id, lease, database);
    }
  } else {
    await voidIt();
  }

  return getApiEnvelopeStatus(client, envelope.id, database);
}

// ---------------------------------------------------------------------------
// The finished files

export type ApiEnvelopeFile = {
  body: Uint8Array;
  fileName: string;
  sha256: string;
};

/**
 * The sealed PDF or the audit certificate of a finished envelope, read from
 * storage and checked against the fingerprint recorded when it was sealed.
 * Nothing is rebuilt and nothing unchecked is handed out: a file that is
 * missing or no longer matches is refused.
 */
export async function getApiEnvelopeFile(
  client: ApiClient,
  envelopeId: string,
  kind: "certificate" | "signed-pdf",
  {
    database = getDb(),
    storageService = createStorageService(),
  }: { database?: DbPool; storageService?: StorageService } = {},
): Promise<ApiEnvelopeFile> {
  const envelope = await findClientEnvelope(client, envelopeId, database);
  const signers = await listSigners(envelope.id, database);

  if (!isVerifiedComplete(envelope, signers)) {
    throw new PrivateApiError(
      "The envelope is not finished: every signer must sign before its files exist.",
      409,
      { status: envelope.status },
    );
  }

  const key =
    kind === "signed-pdf" ? envelope.signedPdfKey : envelope.evidenceKey;
  const expected =
    kind === "signed-pdf" ? envelope.signedPdfSha256 : envelope.evidenceSha256;
  let body: Uint8Array;

  try {
    if (!key) {
      throw new StorageObjectNotFoundError(envelope.id);
    }

    body = (await storageService.getObject(key)).body;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new PrivateApiError("This file is no longer available.", 410);
    }

    throw error;
  }

  const sha256 = createHash("sha256").update(body).digest("hex");

  if (sha256 !== expected) {
    throw new PrivateApiError(
      "The stored file does not match the fingerprint recorded when the envelope was sealed, so it is not served.",
      500,
      { integrity: false },
    );
  }

  const safeTitle =
    envelope.title.replace(/[^\p{L}\p{N} ._-]+/gu, "").trim() || "envelope";

  return {
    body,
    fileName:
      kind === "signed-pdf"
        ? `${safeTitle} - signed.pdf`
        : `${safeTitle} - audit certificate.pdf`,
    sha256,
  };
}

/** Errors from the envelope functions underneath, as the API answers them. */
export function toPrivateApiError(error: unknown): PrivateApiError | null {
  if (error instanceof PrivateApiError) {
    return error;
  }

  if (
    error instanceof EnvelopeMutationError ||
    error instanceof ReminderMutationError
  ) {
    return new PrivateApiError(error.message, error.statusCode);
  }

  if (error instanceof z.ZodError) {
    const issue = error.issues[0];

    return new PrivateApiError(
      `Invalid request${issue?.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue?.message ?? "check the body"}.`,
      400,
    );
  }

  return null;
}
