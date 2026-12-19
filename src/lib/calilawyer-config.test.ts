import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// The firm's install at sign.calilawyer.com is the "calilawyer" environment
// of wrangler.jsonc. Wrangler environments inherit almost nothing, and the
// firm's documents must never land in the bucket of the install at
// sign.arshshah.com, so the two must stay apart.

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

type Config = {
  name: string;
  routes: { pattern: string; custom_domain?: boolean }[];
  containers: { name: string; class_name: string }[];
  r2_buckets: { binding: string; bucket_name: string }[];
  durable_objects: { bindings: { name: string; class_name: string }[] };
  exports: Record<string, unknown>;
  env: { calilawyer: Config & { vars: Record<string, string> } };
};

function readConfig(): Config {
  const text = readFileSync(path.join(repoRoot, "wrangler.jsonc"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
    .replace(/,(\s*[}\]])/g, "$1");

  return JSON.parse(text) as Config;
}

test("the firm's install is a separate Worker, container and bucket", () => {
  const config = readConfig();
  const firm = config.env.calilawyer;

  assert.notEqual(firm.name, config.name);
  assert.notEqual(firm.containers[0].name, config.containers[0].name);
  assert.notEqual(
    firm.r2_buckets[0].bucket_name,
    config.r2_buckets[0].bucket_name,
  );
  // The Worker reads the bucket through this binding name.
  assert.equal(firm.r2_buckets[0].binding, "DOCUMENTS");
});

test("the firm's install is served at sign.calilawyer.com and tells the app so", () => {
  const firm = readConfig().env.calilawyer;

  assert.deepEqual(firm.routes, [
    { pattern: "sign.calilawyer.com", custom_domain: true },
  ]);
  assert.equal(firm.vars.APP_URL, "https://sign.calilawyer.com");
});

test("the firm's install repeats the container class and its Durable Object", () => {
  const firm = readConfig().env.calilawyer;
  const exportedClass = firm.containers[0].class_name;

  assert.equal(firm.durable_objects.bindings[0].class_name, exportedClass);
  assert.ok(exportedClass in firm.exports);
});
