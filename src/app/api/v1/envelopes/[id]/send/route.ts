import { getDb } from "@/lib/db/connection";
import { sendApiEnvelope } from "@/lib/private-api";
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
    "private_api_send_failure",
    async (client) => {
      const { id } = await context.params;
      const body = await readJsonBody(request, 16 * 1024);

      return apiJson(await sendApiEnvelope(client, id, body ?? {}, getDb()));
    },
  );
}
