import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// The firm's install at sign.calilawyer.com is its own Wrangler file. The
// firm's documents must never land in the bucket of the install at
// sign.arshshah.com, and wrangler.jsonc must stay free of environments:
// Cloudflare's builds read it, and Wrangler warns about every command that
// omits --env once it defines any.

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

type Config = {
  name: string;
  routes: { pattern: string; custom_domain?: boolean }[];
  vars: Record<string, string>;
  containers: { name: string; class_name: string }[];
  r2_buckets: { binding: string; bucket_name: string }[];
  durable_objects: { bindings: { name: string; class_name: string }[] };
  exports: Record<string, unknown>;
  env?: unknown;
  workers_dev?: boolean;
};

function readConfig(file: string): Config {
  const text = readFileSync(path.join(repoRoot, file), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
    .replace(/,(\s*[}\]])/g, "$1");

  return JSON.parse(text) as Config;
}

const main = () => readConfig("wrangler.jsonc");
const firm = () => readConfig("wrangler.calilawyer.jsonc");

test("the firm's install is a separate Worker, container and bucket", () => {
  assert.notEqual(firm().name, main().name);
  assert.notEqual(firm().containers[0].name, main().containers[0].name);
  assert.notEqual(
    firm().r2_buckets[0].bucket_name,
    main().r2_buckets[0].bucket_name,
  );
  // The Worker reads the bucket through this binding name.
  assert.equal(firm().r2_buckets[0].binding, "DOCUMENTS");
});

test("the firm's install is served at sign.calilawyer.com and tells the app so", () => {
  assert.deepEqual(firm().routes, [
    { pattern: "sign.calilawyer.com", custom_domain: true },
  ]);
  assert.equal(firm().vars.APP_URL, "https://sign.calilawyer.com");
});

test("the firm's install names the container class and its Durable Object", () => {
  const exportedClass = firm().containers[0].class_name;

  assert.equal(firm().durable_objects.bindings[0].class_name, exportedClass);
  assert.ok(exportedClass in firm().exports);
});

test("wrangler.jsonc defines no environments", () => {
  assert.equal(main().env, undefined);
});

test("the firm's install differs from wrangler.jsonc only in its name, address, container and bucket", () => {
  // The firm's file repeats every setting of wrangler.jsonc, and the firm's
  // install is redeployed by hand, so a setting changed in one file only
  // would skip the firm without any other sign.
  const normalize = (config: Config): unknown => {
    const copy = structuredClone(config) as Partial<Config>;

    delete copy.name;
    delete copy.routes;
    delete copy.vars;
    delete copy.workers_dev;
    copy.containers = copy.containers?.map((container) => ({
      ...container,
      name: "",
    }));
    copy.r2_buckets = copy.r2_buckets?.map((bucket) => ({
      ...bucket,
      bucket_name: "",
    }));

    return copy;
  };

  assert.deepEqual(normalize(firm()), normalize(main()));
});
