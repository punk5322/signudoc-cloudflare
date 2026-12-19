// Loopback egress proxy for the paired webhook run. SignuDoc's server is
// started with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY pointing here, so its
// webhook POST to https://203.0.113.10/... (a documentation-range address the
// unchanged webhook URL check accepts) arrives here as a CONNECT. Only that one
// host:port is tunnelled; every other CONNECT gets 403, so nothing can leave
// the computer through it. TLS is ended with a disposable certificate made by
// make-certs.sh, and the request is forwarded as plain HTTP to a receiver on
// 127.0.0.1.
//
// Usage:
//   node egress-proxy.mjs --certs <dir> --target 127.0.0.1:3598 \
//     [--listen 127.0.0.1:47432] [--fail-first <event>] [--log <file>]
//
// --fail-first completed answers 502 to the first attempt of each
// envelope.completed delivery (by its x-signudoc-delivery id) without
// forwarding it, so the receiver sees only SignuDoc's automatic retry. Logs hold no secret: the signature header
// is logged as its timestamp and a SHA-256 of the whole header.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import tls from "node:tls";

const ALLOWED = "203.0.113.10:443";
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const certs = option("--certs");
const target = option("--target");
const listen = option("--listen", "127.0.0.1:47432");
const failFirst = option("--fail-first", null);
const logFile = option("--log");

if (!certs || !target) {
  console.error("Needs --certs <dir> and --target <127.0.0.1:port>.");
  process.exit(2);
}

const [targetHost, targetPort] = target.split(":");
const [listenHost, listenPort] = listen.split(":");

for (const host of [targetHost, listenHost]) {
  if (host !== "127.0.0.1") {
    console.error(`Refusing ${host}: listen and target must be 127.0.0.1.`);
    process.exit(2);
  }
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const log = (entry) => {
  const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
};

const secureContext = tls.createSecureContext({
  cert: readFileSync(path.join(certs, "leaf.pem")),
  key: readFileSync(path.join(certs, "leaf.key")),
});
const seen = new Set();

const inner = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    const signature = request.headers["x-signature"] ?? "";
    const delivery = request.headers["x-signudoc-delivery"] ?? null;
    let event = {};
    try {
      const payload = JSON.parse(body.toString("utf8"));
      event = {
        envelopeId: payload.data?.envelope?.id ?? null,
        externalRef: payload.data?.envelope?.externalRef ?? null,
        payloadId: payload.id,
        type: payload.type,
      };
    } catch {
      event = { type: "unreadable body" };
    }
    const entry = {
      ...event,
      bodySha256: sha256(body),
      delivery,
      method: request.method,
      path: request.url,
      signatureSha256: sha256(String(signature)),
      signatureTimestamp: /t=(\d+)/.exec(String(signature))?.[1] ?? null,
      userAgent: request.headers["user-agent"] ?? null,
    };

    if (
      failFirst &&
      request.headers["x-signudoc-event"] === failFirst &&
      delivery &&
      !seen.has(delivery)
    ) {
      seen.add(delivery);
      log({ ...entry, answered: 502, forwarded: false });
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("Forced 502 for the first attempt of this delivery.\n");
      return;
    }

    const upstream = http.request(
      {
        headers: { ...request.headers, host: target },
        host: targetHost,
        method: request.method,
        path: request.url,
        port: Number(targetPort),
      },
      (answer) => {
        log({ ...entry, answered: answer.statusCode, forwarded: true });
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", (error) => {
      log({ ...entry, answered: 502, error: error.code, forwarded: false });
      response.writeHead(502);
      response.end();
    });
    upstream.end(body);
  });
});

const proxy = http.createServer((_request, response) => {
  response.writeHead(405);
  response.end();
});

proxy.on("connect", (request, socket) => {
  if (request.url !== ALLOWED) {
    log({ answered: 403, connect: request.url });
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  log({ answered: 200, connect: request.url });
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  inner.emit(
    "connection",
    new tls.TLSSocket(socket, { isServer: true, secureContext }),
  );
});

proxy.listen(Number(listenPort), listenHost, () =>
  log({ listening: listen, target, failFirst }),
);
