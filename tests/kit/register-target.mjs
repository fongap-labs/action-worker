// Preload (node --import): maps "#target/<path>" specifiers to files inside the
// repository under test, so pack suites can import target source without a
// relative path that would point back into this repository.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const prefix = "#target/";
const root = process.env.CENTRAL_TEST_TARGET_ROOT ?? "";
if (!root || !isAbsolute(root)) {
  throw new Error(
    "CENTRAL_TEST_TARGET_ROOT must be an absolute path to the repository under test."
  );
}
const base = resolve(root);

// Business repositories migrate their own tooling between JavaScript and
// TypeScript over time, and a central pack must pass on both the base and head
// revision of that migration. Resolve the exact requested file first; only when
// it is absent fall back to the same stem with the other source extension. The
// fallback never leaves the requested directory, so the target-root boundary
// below still applies to the final path.
/** @type {ReadonlyArray<readonly [string, string]>} */
const sourceExtensionPairs = [
  [".mjs", ".ts"],
  [".js", ".ts"],
  [".ts", ".mjs"],
  [".ts", ".js"],
];

/** @param {string} file */
function withSourceExtensionFallback(file) {
  if (existsSync(file)) return file;
  for (const [from, to] of sourceExtensionPairs) {
    if (!file.endsWith(from)) continue;
    const candidate = file.slice(0, -from.length) + to;
    if (existsSync(candidate)) return candidate;
  }
  return file;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith(prefix)) {
      return nextResolve(specifier, context);
    }
    const file = withSourceExtensionFallback(resolve(join(base, specifier.slice(prefix.length))));
    if (file !== base && !file.startsWith(base + sep)) {
      throw new Error(`Target import escapes the target root: ${specifier}`);
    }
    return nextResolve(pathToFileURL(file).href, context);
  },
});
