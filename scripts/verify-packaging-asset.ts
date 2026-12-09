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
    msi: ["d0cf11e0a1b11ae1"],
    deb: ["213c617263683e0a"],
    rpm: ["edabeedb"],
    appimage: ["7f454c46"],
  };
  const expected = signatures[format];
  if (!expected) {
    return;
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
