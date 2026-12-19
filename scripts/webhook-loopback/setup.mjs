// One-time setup of a disposable SignuDoc install for the paired run, against
// its running server. Run it with no proxy variables set.
//
//   node setup.mjs --base http://127.0.0.1:3300 --repo <signudoc checkout> \
//     --secrets <folder> --outbox <EMAIL_CAPTURE_DIR> \
//     --webhook-url https://203.0.113.10/api/webhooks/signudoc
//
// DATABASE_URL, BETTER_AUTH_SECRET and SETUP_TOKEN must be the server's. It:
//   1. finishes first-run setup with a made-up administrator;
//   2. signs up two firm staff accounts, Alder & Birch LLP (firm A, the one
//      the CMS uses) and Cedar Legal Group (firm B, the isolation probe), and
//      verifies each through the captured verification email;
//   3. makes both firms and their API keys with `npm run api-clients`;
//   4. adds firm A's webhook at --webhook-url, and firm B's at a separate path
//      on the same host so any firm B event would show in the proxy log.
//
// Every password, key and webhook secret is written to its own mode-600 file
// in --secrets and never printed. The printed lines hold only ids and file
// names.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) throw new Error(`Missing ${name}.`);
  return args[index + 1];
};
const base = option("--base");
const repo = option("--repo");
const secrets = option("--secrets");
const outbox = option("--outbox");
const webhookUrl = option("--webhook-url");

if (new URL(base).hostname !== "127.0.0.1") {
  throw new Error("--base must be on 127.0.0.1.");
}
for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
  if (process.env[name]) throw new Error(`Unset ${name} for setup.`);
}

mkdirSync(secrets, { mode: 0o700, recursive: true });
const keep = (name, value) => {
  const file = path.join(secrets, name);
  writeFileSync(file, value, { mode: 0o600 });
  chmodSync(file, 0o600);
  return name;
};
const password = () => randomBytes(24).toString("base64url");
const run = randomUUID().slice(0, 6);

async function post(url, body) {
  const response = await fetch(`${base}${url}`, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: base },
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${url} answered ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  return text;
}

function verificationLink(email) {
  for (const file of readdirSync(outbox).sort().reverse()) {
    if (!file.endsWith(".json")) continue;
    const message = JSON.parse(readFileSync(path.join(outbox, file), "utf8"));
    if (![message.to].flat().includes(email)) continue;
    const link = /https?:\/\/\S*\/api\/auth\/verify-email\S*/.exec(
      String(message.text),
    );
    if (link) return link[0];
  }
  return null;
}

function apiClients(...rest) {
  return execFileSync(
    "npm",
    ["run", "--silent", "api-clients", "--", ...rest],
    {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    },
  );
}

// 1. First-run setup.
// New accounts must share the administrator's email domain.
const adminEmail = `admin-${run}@firm.example.test`;
const adminPassword = password();
keep("admin-password", adminPassword);
await post("/api/setup", {
  email: adminEmail,
  fullName: "Paired Run Administrator",
  organizationName: "Paired Run Install",
  password: adminPassword,
  setupToken: process.env.SETUP_TOKEN,
  supportAddress: `support-${run}@install.example.test`,
});
console.log(`setup: administrator ${adminEmail} (password in admin-password)`);

// 2 to 4. The firms.
const firms = [
  {
    file: "firm-a",
    hook: webhookUrl,
    name: "Alder & Birch LLP",
    slug: "alder",
  },
  {
    file: "firm-b",
    hook: new URL("/firm-b-isolation-probe", webhookUrl).toString(),
    name: "Cedar Legal Group",
    slug: "cedar",
  },
];
const summary = {};

for (const firm of firms) {
  const email = `staff-${run}-${firm.slug}@firm.example.test`;
  const staffPassword = password();
  keep(`${firm.file}-staff-password`, staffPassword);
  await post("/api/auth/sign-up/email", {
    email,
    name: `${firm.name} staff`,
    password: staffPassword,
  });

  // The verification email is sent after sign-up answers.
  let link = null;
  for (let i = 0; i < 20 && !link; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    link = verificationLink(email);
  }
  if (!link) throw new Error(`No verification email reached ${email}.`);
  const verify = new URL(link);
  const verified = await fetch(`${base}${verify.pathname}${verify.search}`, {
    redirect: "manual",
  });
  if (verified.status >= 400) {
    throw new Error(`Verifying ${email} answered ${verified.status}.`);
  }

  const made = apiClients("--create", "--name", firm.name, "--email", email);
  const clientId = /^client (\S+)/m.exec(made)[1];
  keep(`${firm.file}-api-key`, /^key +(sdk_\S+)/m.exec(made)[1]);

  const hook = apiClients(
    "--add-webhook",
    "--client",
    clientId,
    "--url",
    firm.hook,
    "--events",
    "sent,signed,completed,voided",
  );
  const webhookId = /^webhook (\S+)/m.exec(hook)[1];
  keep(`${firm.file}-webhook-secret`, /^secret +(whsec_\S+)/m.exec(hook)[1]);

  summary[firm.file] = {
    clientId,
    staffEmail: email,
    webhookId,
    webhookUrl: firm.hook,
  };
  console.log(
    `${firm.file}: ${firm.name}, client ${clientId}, staff ${email}, webhook ${webhookId} -> ${firm.hook}`,
  );
}

writeFileSync(
  path.join(secrets, "setup.json"),
  JSON.stringify({ base, run, ...summary }, null, 2),
  { mode: 0o600 },
);
console.log(
  `secrets: ${readdirSync(secrets).sort().join(", ")} in the secrets folder, each mode 600`,
);
