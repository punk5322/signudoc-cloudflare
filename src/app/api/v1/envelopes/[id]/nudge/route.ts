import { getDb } from "@/lib/db/connection";
import { nudgeApiEnvelope } from "@/lib/private-api";
import { apiJson, handleApiRequest } from "@/lib/private-api-route";

/** Emails a reminder to the signer whose turn it is. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleApiRequest(
    request,
    "private_api_nudge_failure",
    async (client) => {
      const { id } = await context.params;

      return apiJson(await nudgeApiEnvelope(client, id, getDb()));
    },
  );
}
