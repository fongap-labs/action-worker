import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNativeLauncher } from "../scripts/build-native-launcher.ts";

test("native launcher rejects unsafe configuration before building", async () => {
  await assert.rejects(() => buildNativeLauncher("example.exe", "../program", "PRODUCT_DATA"));
  await assert.rejects(() => buildNativeLauncher("example.exe", "program", "INVALID=VALUE"));
});
