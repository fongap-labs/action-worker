import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(
  readFileSync(new URL("../rust-engine/dist/manifest.json", import.meta.url), "utf8")
) as Record<string, unknown>;
const cargo = readFileSync(new URL("../rust-engine/Cargo.toml", import.meta.url), "utf8");

test("rust build manifest pins the package identity and a full digest", () => {
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.name, /^name\s*=\s*"([^"]+)"/m.exec(cargo)?.[1]);
  assert.equal(manifest.version, /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1]);
  assert.match(String(manifest.sha256), /^[0-9a-f]{64}$/);
  assert.equal(typeof manifest.target, "string");
  assert.ok((manifest.target as string).length > 0);
  assert.ok(Number.isSafeInteger(manifest.bytes));
  assert.ok((manifest.bytes as number) > 0);
});
