import { getDb } from "@/lib/db/connection";
import { getApiEnvelopeStatus } from "@/lib/private-api";
import { apiJson, handleApiRequest } from "@/lib/private-api-route";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleApiRequest(
    request,
    "private_api_status_failure",
    async (client) => {
      const { id } = await context.params;

      return apiJson(await getApiEnvelopeStatus(client, id, getDb()));
    },
  );
}
