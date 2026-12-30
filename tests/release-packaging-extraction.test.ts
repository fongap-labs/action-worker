import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import {
  EXTRACTED_DIRECTORY_ENV,
  extractPackagingAsset,
} from "../scripts/extract-packaging-asset.ts";

function tarHeader(name: string, size: number, mode: number, type: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function makeTarGz(entries: Array<{ name: string; type: "file" | "directory"; data?: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    chunks.push(tarHeader(entry.name, data.length, entry.type === "directory" ? 0o755 : 0o644, entry.type === "directory" ? "5" : "0"));
    if (data.length > 0) {
      chunks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding > 0) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

const workerTarget = {
  type: "worker",
  platform: "any",
  arch: "any",
  format: "tar.gz",
};

test("release acceptance extracts archives centrally and exports the extracted directory", async () => {
  const workflow = parse(
    readFileSync(".github/workflows/release-app.yml", "utf8")
  ) as {
    jobs: { build: { steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }> } };
  };
  const steps = workflow.jobs.build.steps ?? [];
  const names = steps.map((step) => step.name ?? "");
  const extraction = steps.find((step) => step.name === "解压发布包用于产品验收");
  assert.ok(extraction);
  const extractIndex = names.indexOf("解压发布包用于产品验收");
  for (const acceptance of [
    "Run product acceptance (PowerShell)",
    "Run product acceptance (Node)",
  ]) {
    assert.ok(extractIndex >= 0 && extractIndex < names.indexOf(acceptance), acceptance);
  }
  assert.ok(names.indexOf("组装声明的发布包") < extractIndex);
  assert.match(extraction.if ?? "", /matrix\.acceptance_script != ''/);
  assert.match(extraction.if ?? "", /matrix\.packaging\.format == 'zip'/);
  assert.match(extraction.if ?? "", /matrix\.packaging\.format == 'tar\.gz'/);
  assert.equal(extraction.env?.PACKAGING_TARGET, "${{ toJSON(matrix.packaging) }}");
  assert.equal(extraction.env?.PACKAGING_ASSETS_JSON, "${{ matrix.packaging_assets_json }}");
  assert.match(extraction.run ?? "", /scripts\/extract-packaging-asset\.ts/);
  assert.match(extraction.run ?? "", /"\$GITHUB_ENV"/);
  assert.doesNotMatch(extraction.run ?? "", /tar\.exe|7z\.exe|Expand-Archive|unzip/);
});

test("central extraction accepts normal unicode and space paths and rejects corrupt or escaping archives", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-release-extract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "worker.tar.gz");
  writeFileSync(
    archive,
    makeTarGz([
      { name: "产品 目录/", type: "directory" },
      { name: "产品 目录/hello world.txt", type: "file", data: Buffer.from("hello") },
      { name: "产品 目录/空 目录/", type: "directory" },
    ])
  );
  const destination = join(root, "解压 目录");
  const result = await extractPackagingAsset(workerTarget, archive, destination);
  assert.deepEqual(result, {
    directory: resolve(destination),
    format: "tar.gz",
    entries: 1,
    bytes: 5,
  });
  assert.equal(
    readFileSync(join(destination, "产品 目录/hello world.txt"), "utf8"),
    "hello"
  );
  assert.ok(statSync(join(destination, "产品 目录/空 目录")).isDirectory());

  const corrupt = join(root, "corrupt.tar.gz");
  const compressed = readFileSync(archive);
  writeFileSync(corrupt, compressed.subarray(0, compressed.length - 8));
  const corruptDestination = join(root, "corrupt-out");
  await assert.rejects(extractPackagingAsset(workerTarget, corrupt, corruptDestination));
  assert.equal(existsSync(corruptDestination), false);

  const hostile = join(root, "hostile.tar.gz");
  writeFileSync(
    hostile,
    makeTarGz([{ name: "../escape.txt", type: "file", data: Buffer.from("bad") }])
  );
  const hostileDestination = join(root, "hostile-out");
  await assert.rejects(extractPackagingAsset(workerTarget, hostile, hostileDestination));
  assert.equal(existsSync(hostileDestination), false);
  assert.equal(existsSync(join(root, "escape.txt")), false);

  await assert.rejects(
    extractPackagingAsset(
      { type: "plugin", platform: "any", arch: "any", format: "tgz" },
      archive,
      join(root, "unsupported")
    ),
    /Only ZIP and TAR\.GZ/
  );
});

test("extraction CLI records the central contract in GITHUB_ENV", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-release-extract-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "worker.tar.gz");
  writeFileSync(
    archive,
    makeTarGz([{ name: "payload.txt", type: "file", data: Buffer.from("payload") }])
  );
  const destination = join(root, "extracted");
  const environmentFile = join(root, "github-env");
  const script = resolve("scripts/extract-packaging-asset.ts");
  const result = spawnSync(
    process.execPath,
    [
      script,
      JSON.stringify(workerTarget),
      archive,
      destination,
      environmentFile,
    ],
    { cwd: root, encoding: "utf8", windowsHide: true }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), resolve(destination));
  assert.equal(
    readFileSync(environmentFile, "utf8"),
    `${EXTRACTED_DIRECTORY_ENV}=${resolve(destination)}\n`
  );
});

test("extraction CLI accepts the same JSON file handoff", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw release extract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "worker.tar.gz");
  writeFileSync(archive, makeTarGz([{ name: "payload.txt", type: "file", data: Buffer.from("payload") }]));
  const target = join(root, "target file.json");
  writeFileSync(target, JSON.stringify(workerTarget));
  const destination = join(root, "extracted");
  const result = spawnSync(process.execPath, [resolve("scripts/extract-packaging-asset.ts"), "@" + target, archive, destination], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(destination, "payload.txt"), "utf8"), "payload");
});
