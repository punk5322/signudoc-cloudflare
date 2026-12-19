import { getDb } from "./db/connection.ts";
import { getApiEnvelopeFile } from "./private-api.ts";
import { handleApiRequest } from "./private-api-route.ts";

/** The sealed PDF or audit certificate, with the SHA-256 it was checked against. */
export function envelopeFileRoute(kind: "certificate" | "signed-pdf") {
  return async (
    request: Request,
    context: { params: Promise<{ id: string }> },
  ) =>
    handleApiRequest(request, `private_api_${kind}_failure`, async (client) => {
      const { id } = await context.params;
      const file = await getApiEnvelopeFile(client, id, kind, {
        database: getDb(),
      });

      return new Response(Buffer.from(file.body), {
        headers: {
          "cache-control": "private, no-store",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
          "content-length": String(file.body.byteLength),
          "content-type": "application/pdf",
          "x-content-sha256": file.sha256,
        },
      });
    });
}
