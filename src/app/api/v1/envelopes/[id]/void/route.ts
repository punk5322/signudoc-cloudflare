import { getDb } from "@/lib/db/connection";
import { voidApiEnvelope } from "@/lib/private-api";
import {
  apiJson,
  handleApiRequest,
  readJsonBody,
} from "@/lib/private-api-route";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleApiRequest(
    request,
    "private_api_void_failure",
    async (client) => {
      const { id } = await context.params;
      const body = (await readJsonBody(request, 16 * 1024)) as {
        reason?: unknown;
      } | null;
      const reason = typeof body?.reason === "string" ? body.reason : null;

      return apiJson(await voidApiEnvelope(client, id, reason, getDb()));
    },
  );
}
