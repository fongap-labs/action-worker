import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function engineBinaryPath(): string {
  return (
    process.env.AW_ENGINE_BIN ??
    join(
      ROOT,
      "rust-engine",
      "target",
      "debug",
      `aw-engine${process.platform === "win32" ? ".exe" : ""}`
    )
  );
}
