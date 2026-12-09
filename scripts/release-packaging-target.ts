import releaseBuild from "../contracts/release-build.json" with { type: "json" };
import { CliError } from "./runtime-command.ts";

const packagingSchema = releaseBuild.properties.builds.items.properties.packaging;
const combinations = packagingSchema.oneOf.map(({ properties }) => properties);

export type PackagingTarget = {
  type: string;
  platform: string;
  arch: string;
  format: string;
  product?: string;
};

export function parsePackagingTarget(value: unknown): PackagingTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("The packaging target is invalid.", 65);
  }
  const entry = value as Record<string, unknown>;
  const { type, platform, arch, format, product } = entry;
  if (
    Object.keys(entry).some(
      (key) => !["type", "platform", "arch", "format", "product"].includes(key)
    ) ||
    (product !== undefined &&
      (typeof product !== "string" || !/^[A-Za-z][A-Za-z0-9-]*$/.test(product))) ||
    typeof type !== "string" ||
    typeof platform !== "string" ||
    typeof arch !== "string" ||
    typeof format !== "string"
  ) {
    throw new CliError("The packaging target is invalid.", 65);
  }
  if (
    !combinations.some(
      (rule) =>
        rule.type.const === type &&
        rule.platform.const === platform &&
        rule.arch.enum.includes(arch) &&
        rule.format.enum.includes(format)
    )
  ) {
    throw new CliError("Packaging target combination is invalid.", 65);
  }
  }
  return {
    type,
    platform,
    arch,
    format,
    ...(typeof product === "string" ? { product } : {}),
  };
}

export function resolvePackagingNames(target: unknown) {
  const { product, platform, arch, format, type } = parsePackagingTarget(target);
  if (!product) {
    throw new CliError("A product name is required to derive packaging names.", 65);
  }
  const platformName = platform === "windows" ? "win" : platform;
  const executable = platform === "windows" ? `${product}.exe` : product;
  const launcher = platform === "macos" ? `${product}.app` : executable;
  const suffix = type === "installer" ? "-setup" : type === "cli" ? "-cli" : "";
  const stem = `${product}${suffix}-${platformName}-${arch}`;
  return {
    executable,
    launcher,
    command: product.toLowerCase(),
    cli: platform === "windows" ? `${product}.cmd` : product.toLowerCase(),
    archive: `${stem}.${format}`,
  };
}
