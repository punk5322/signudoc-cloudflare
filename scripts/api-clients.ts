// Manages the firms that may call the private API (/api/v1) and their keys.
// See docs/private-api.md. A key is printed once, when it is made; only its
// SHA-256 is stored.
//
//   DATABASE_URL=postgres://...   the install's database
//
//   npm run api-clients -- --list
//   npm run api-clients -- --create --name "Firm name" --email sender@firm.example
//   npm run api-clients -- --add-key --client <client id>
//   npm run api-clients -- --revoke --key <key id>
//   npm run api-clients -- --add-webhook --client <client id> --url https://... [--events completed,signed]
//   npm run api-clients -- --remove-webhook --webhook <webhook id>
//
// --create binds the firm to an existing sender account, which owns and
// sends the firm's envelopes. Make that account (and verify its email) in
// the app first; each firm needs an account of its own.

import pg from "pg";

import { WEBHOOK_EVENTS } from "../src/lib/integrations/queue.ts";
import {
  addApiClientWebhook,
  createApiClient,
  issueApiKey,
  PrivateApiError,
  removeApiClientWebhook,
  revokeApiKey,
} from "../src/lib/private-api.ts";

function readArgument(name: string): string | null {
  const index = process.argv.indexOf(name);

  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

function requireArgument(name: string): string {
  const value = readArgument(name)?.trim();

  if (!value) {
    console.error(`Pass ${name}. See docs/private-api.md.`);
    process.exit(1);
  }

  return value;
}

async function main() {
  const connectionString = process.env.DATABASE_URL?.trim();

  if (!connectionString) {
    console.error("Set DATABASE_URL first. See docs/private-api.md.");
    process.exit(1);
  }

  const database = new pg.Pool({ connectionString, max: 2 });

  try {
    if (process.argv.includes("--create")) {
      const made = await createApiClient(
        {
          name: requireArgument("--name"),
          userEmail: requireArgument("--email"),
        },
        database,
      );

      console.log(`client ${made.clientId}`);
      console.log(`key id ${made.keyId}`);
      console.log(`key    ${made.key}   (shown once; store it now)`);
    } else if (process.argv.includes("--add-key")) {
      const issued = await issueApiKey(requireArgument("--client"), database);

      console.log(`key id ${issued.id}`);
      console.log(`key    ${issued.key}   (shown once; store it now)`);
    } else if (process.argv.includes("--revoke")) {
      const revoked = await revokeApiKey(requireArgument("--key"), database);

      console.log(revoked ? "Revoked." : "No active key has that id.");
    } else if (process.argv.includes("--add-webhook")) {
      const added = await addApiClientWebhook(
        {
          clientId: requireArgument("--client"),
          events: (readArgument("--events") ?? WEBHOOK_EVENTS.join(","))
            .split(",")
            .map((event) => event.trim()),
          url: requireArgument("--url"),
        },
        database,
      );

      console.log(`webhook ${added.id}`);
      console.log(`secret  ${added.secret}   (shown once; store it now)`);
    } else if (process.argv.includes("--remove-webhook")) {
      const removed = await removeApiClientWebhook(
        requireArgument("--webhook"),
        database,
      );

      console.log(removed ? "Removed." : "No firm webhook has that id.");
    } else if (process.argv.includes("--list")) {
      const result = await database.query<{
        client: string;
        created: string;
        key: string | null;
        lastUsed: string | null;
        name: string;
        prefix: string | null;
        revoked: string | null;
        sender: string;
      }>(`
        SELECT
          c.id AS client,
          c.name,
          u.email AS sender,
          k.id AS key,
          k.key_prefix AS prefix,
          to_timestamp(k.created_at)::text AS created,
          to_timestamp(k.last_used_at)::text AS "lastUsed",
          to_timestamp(k.revoked_at)::text AS revoked
        FROM api_clients c
        JOIN public."user" u ON u.id = c.user_id
        LEFT JOIN api_keys k ON k.client_id = c.id
        ORDER BY c.name, k.created_at
      `);

      console.table(result.rows);

      const webhooks = await database.query<{
        client: string;
        events: string[];
        url: string;
        webhook: string;
      }>(`
        SELECT api_client_id AS client, id AS webhook, url, events
        FROM webhook_endpoints
        WHERE api_client_id IS NOT NULL
        ORDER BY api_client_id, created_at
      `);

      // Only the host: a URL's path or query can carry the receiver's token.
      console.table(
        webhooks.rows.map((row) => ({
          ...row,
          events: row.events.join(","),
          url: new URL(row.url).host,
        })),
      );
    } else {
      console.error(
        "Pass --list, --create, --add-key, --revoke, --add-webhook or --remove-webhook.",
      );
      process.exitCode = 1;
    }
  } catch (error) {
    if (error instanceof PrivateApiError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      throw error;
    }
  } finally {
    await database.end();
  }
}

await main();
