import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { revokePrivateCiReadToken } from "../scripts/revoke-private-ci-read-token.ts";

const token = `ghs_${"a".repeat(28)}-._~+/`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aw-private-ci-token-"));
  const commandDirectory = join(root, "_runner_file_commands");
  await mkdir(commandDirectory);
  const outputFile = join(commandDirectory, "set_output_fixture");
  await writeFile(outputFile, `token=${token}\ninstallation-id=123\n`);
  return { root, commandDirectory, outputFile };
}

test("revokes the private target token and removes its runner output file", async () => {
  const state = await fixture();
  try {
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    await revokePrivateCiReadToken(token, state.root, "https://api.example.test", async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method ?? "",
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      return new Response(null, { status: 204 });
    });
    assert.deepEqual(calls, [
      {
        url: "https://api.example.test/installation/token",
        method: "DELETE",
        authorization: `Bearer ${token}`,
      },
    ]);
    assert.deepEqual(await readdir(state.commandDirectory), []);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test("removes the output file but blocks target CI when revocation fails", async () => {
  const state = await fixture();
  try {
    await assert.rejects(
      revokePrivateCiReadToken(token, state.root, "https://api.example.test", async () =>
        new Response(null, { status: 401 })
      ),
      /could not be revoked/
    );
    assert.deepEqual(await readdir(state.commandDirectory), []);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test("rejects unsafe token values before making a request", async () => {
  const state = await fixture();
  try {
    let requested = false;
    await assert.rejects(
      revokePrivateCiReadToken("bad token\ninjected", state.root, undefined, async () => {
        requested = true;
        return new Response(null, { status: 204 });
      }),
      /malformed/
    );
    assert.equal(requested, false);
    assert.equal((await readFile(state.outputFile, "utf8")).includes(token), true);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});
