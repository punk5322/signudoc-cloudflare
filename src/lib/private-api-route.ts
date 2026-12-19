import { getDb } from "./db/connection.ts";
import {
  authenticateApiKey,
  toPrivateApiError,
  type ApiClient,
} from "./private-api.ts";
import { logRouteError, logSecurityEvent } from "./security/logging.ts";
import { consumeRateLimit } from "./security/rate-limit.ts";
import { getClientIpAddress, getRequestPathname } from "./security/request.ts";
import { readLimitedBody } from "./utils/limited-body.ts";

// What every /api/v1 route does around its own work: the key, the rate
// limits, and turning errors into answers. Answers are never cached. It uses
// the platform's Response rather than next/server so the database tests can
// run it as it is.

const NO_STORE = { "cache-control": "private, no-store" };
const WINDOW_MS = 10 * 60 * 1000;

export function apiJson(body: unknown, status = 200) {
  return Response.json(body, { headers: NO_STORE, status });
}

async function rateLimited(
  request: Request,
  input: { category: string; key: string; limit: number; userId?: string },
): Promise<Response | null> {
  const decision = await consumeRateLimit({
    key: input.key,
    limit: input.limit,
    windowMs: WINDOW_MS,
  });

  if (decision.allowed) {
    return null;
  }

  logSecurityEvent("warn", {
    category: input.category,
    ipAddress: getClientIpAddress(request.headers),
    message: "Rate limit exceeded.",
    path: getRequestPathname(request),
    userId: input.userId ?? null,
  });

  return Response.json(
    { error: "Too many requests. Please try again soon." },
    {
      headers: {
        ...NO_STORE,
        "retry-after": String(decision.retryAfterSeconds),
      },
      status: 429,
    },
  );
}

export async function handleApiRequest(
  request: Request,
  category: string,
  work: (client: ApiClient) => Promise<Response>,
): Promise<Response> {
  const ipAddress = getClientIpAddress(request.headers);
  const client = await authenticateApiKey(
    request.headers.get("authorization"),
    getDb(),
  );

  if (!client) {
    // Counted only when the key is refused, so guessing keys is slow while
    // a working key is never held back by someone else's bad ones.
    const limited = await rateLimited(request, {
      category: "private_api_bad_key",
      key: `private-api-bad-key:${ipAddress ?? "unknown"}`,
      limit: 20,
    });

    return limited ?? apiJson({ error: "Unauthorized." }, 401);
  }

  const limited = await rateLimited(request, {
    category: "private_api_rate_limited",
    key: `private-api:${client.id}`,
    limit: 600,
    userId: client.userId,
  });

  if (limited) {
    return limited;
  }

  try {
    return await work(client);
  } catch (error) {
    const known = toPrivateApiError(error);

    if (known) {
      if (known.statusCode >= 500) {
        logRouteError(error, {
          category,
          ipAddress,
          message: known.message,
          path: getRequestPathname(request),
          userId: client.userId,
        });
      }

      return apiJson(
        { error: known.message, ...known.details },
        known.statusCode,
      );
    }

    logRouteError(error, {
      category,
      ipAddress,
      message: "Unexpected failure in the private API.",
      path: getRequestPathname(request),
      userId: client.userId,
    });

    return apiJson({ error: "Something went wrong. Try again later." }, 500);
  }
}

/** The JSON body, or null when it is missing, not JSON, or over maxBytes. */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  const body = await readLimitedBody(request, maxBytes);

  if (!body) {
    return null;
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}
