import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { CliError } from "./runtime-command.ts";

export async function resolvePortableLaunch(
  launcher: string,
  entry: string
): Promise<{ executable: string; cwd: string; data: string; other: string }> {
  const root = dirname(await realpath(launcher));
  const app = join(root, "App");
  const data = join(root, "Data");
  const other = join(root, "Other");
  for (const path of [app, data, other]) {
    if (!(await lstat(path)).isDirectory()) {
      throw new CliError("Portable launch requires real package directories.", 65);
    }
  }
  if (!entry || isAbsolute(entry) || entry.split(/[\\/]/).some((part) => part === "..")) {
    throw new CliError("Portable entry must be relative to the application directory.", 65);
  }
  const executable = await realpath(join(app, entry));
  const path = relative(await realpath(app), executable);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new CliError("Portable entry must remain inside the application directory.", 65);
  }
  if (!(await lstat(executable)).isFile()) {
    throw new CliError("Portable entry must resolve to a regular executable file.", 65);
  }
  return { executable, cwd: app, data, other };
}
