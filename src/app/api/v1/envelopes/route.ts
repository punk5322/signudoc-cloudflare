import {
  createApiEnvelope,
  findApiEnvelopeByExternalRef,
} from "@/lib/private-api";
import { getDb } from "@/lib/db/connection";
import {
  apiJson,
  handleApiRequest,
  readJsonBody,
} from "@/lib/private-api-route";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";

export const maxDuration = 120;

// A PDF at the upload limit, in base64, with room for the rest of the body.
const MAX_BODY_BYTES = Math.ceil(MAX_UPLOAD_SIZE_BYTES / 3) * 4 + 256 * 1024;

/** Makes a firm's envelope and, unless send is false, sends it. */
export async function POST(request: Request) {
  return handleApiRequest(
    request,
    "private_api_create_failure",
    async (client) => {
      const body = await readJsonBody(request, MAX_BODY_BYTES);

      if (body === null) {
        return apiJson({ error: "Send a JSON body of at most 28 MB." }, 400);
      }

      const result = await createApiEnvelope(client, body, {
        database: getDb(),
      });

      return apiJson(
        { ...result.envelope, duplicate: !result.created },
        result.created ? 201 : 200,
      );
    },
  );
}

/** Finds a firm's envelope by its externalRef, for a caller that lost the answer to its create. */
export async function GET(request: Request) {
  return handleApiRequest(
    request,
    "private_api_lookup_failure",
    async (client) => {
      const externalRef = new URL(request.url).searchParams.get("externalRef");

      if (!externalRef) {
        return apiJson({ error: "Pass externalRef." }, 400);
      }

      return apiJson(
        await findApiEnvelopeByExternalRef(client, externalRef, getDb()),
      );
    },
  );
}
