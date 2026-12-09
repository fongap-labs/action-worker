import { lstat, open } from "node:fs/promises";
import { parsePackagingTarget } from "./release-packaging-target.ts";
import { CliError, runCommand } from "./runtime-command.ts";

export async function verifyPackagingAsset(target: unknown, path: string): Promise<void> {
  const { format, type } = parsePackagingTarget(target);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size === 0) {
    throw new CliError("Expected a nonempty regular release asset.", 66);
  }
  const signatures: Record<string, string[]> = {
    zip: ["504b0304"],
    apk: ["504b0304"],
    aab: ["504b0304"],
    ipa: ["504b0304"],
    tgz: ["1f8b08"],
    "tar.gz": ["1f8b08"],
    exe: ["4d5a"],
    deb: ["213c617263683e0a"],
    appimage: ["7f454c46"],
  };
  const expected = signatures[format];
  if (format === "dmg") {
    const file = await open(path, "r");
    try {
      const trailer = Buffer.alloc(4);
      if (stat.size < 512) {
        throw new CliError("Disk image is missing its required trailer.", 66);
      }
      await file.read(trailer, 0, trailer.length, stat.size - 512);
      if (trailer.toString("ascii") !== "koly") {
        throw new CliError("Disk image trailer does not match its declared format.", 66);
      }
    } finally {
      await file.close();
    }
    return;
  }
  if (format === "oci") {
    const listing = await runCommand("tar", ["-tf", path], { timeoutMs: 120_000 });
    const members = listing
      .toString("utf8")
      .split("\n")
      .map((name) => name.replace(/^\.\//, ""));
    if (!members.includes("oci-layout") || !members.includes("index.json")) {
      throw new CliError("Container archive is missing required OCI layout metadata.", 66);
    }
    return;
  }
  if (!expected) {
    throw new CliError("No verification rule exists for the declared package format.", 66);
  }
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(8);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const header = buffer.subarray(0, bytesRead).toString("hex");
    if (!expected.some((signature) => header.startsWith(signature))) {
      throw new CliError("Release asset header does not match its declared format.", 66);
    }
  } finally {
    await file.close();
  }
  if (["zip", "tar.gz", "tgz", "apk", "aab", "ipa"].includes(format)) {
    const command = format === "tar.gz" || format === "tgz" ? "tar" : "unzip";
    const args = command === "tar" ? ["-tzf", path] : ["-Z", "-1", path];
    const listing = await runCommand(command, args, { timeoutMs: 120_000 });
    const names = listing
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((name) => name.replace(/^\.\//, ""));
    if (
      names.length === 0 ||
      names.some(
        (name) =>
          name.startsWith("/") ||
          name.includes("\\") ||
          /^[A-Za-z]:/.test(name) ||
          name.split("/").includes("..")
      )
    ) {
      throw new CliError("Invalid archive member path.", 66);
    }
    if (
      (format === "apk" && !names.includes("AndroidManifest.xml")) ||
      (format === "aab" && !names.includes("base/manifest/AndroidManifest.xml")) ||
      (format === "ipa" &&
        !names.some((name) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(name))) ||
      (format === "tgz" && !names.includes("package/package.json"))
    ) {
      throw new CliError("Package archive is missing required native metadata.", 66);
    }
    if (type === "portable") {
      const roots = new Set(names.filter(Boolean).map((name) => name.split("/")[0]));
      if (
        roots.size !== 4 ||
        !["App", "Data", "Other"].every((name) => roots.has(name)) ||
        names.some((name) => name.startsWith("Data/") && name !== "Data/")
      ) {
        throw new CliError("Invalid portable package layout.", 66);
      }
    }
    if (command === "unzip") {
      await runCommand("unzip", ["-tq", path], { timeoutMs: 120_000 });
    }
  }
}
