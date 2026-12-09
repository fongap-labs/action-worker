import { lstat, open } from "node:fs/promises";
import { parsePackagingTarget } from "./release-packaging-target.ts";
import { CliError } from "./runtime-command.ts";

export async function verifyPackagingAsset(target: unknown, path: string): Promise<void> {
  const { format } = parsePackagingTarget(target);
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
}
