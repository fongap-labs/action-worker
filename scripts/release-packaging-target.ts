import releaseBuild from "../contracts/release-build.json" with { type: "json" };
import { CliError } from "./runtime-command.ts";

const packagingSchema = releaseBuild.properties.builds.items.properties.packaging;
const combinations = packagingSchema.oneOf.map(({ properties }) => properties);
const nativeArchitectureMap = (
  packagingSchema as typeof packagingSchema & {
    "x-native-architectures": Record<string, Record<string, number | string[]>>;
  }
)["x-native-architectures"];
const nativeToolArchitectureMap = (
  packagingSchema as typeof packagingSchema & {
    "x-native-tool-architectures": Record<string, Record<string, string | string[]>>;
  }
)["x-native-tool-architectures"];

export type PackagingTarget = {
  type: string;
  platform: string;
  arch: string;
  format: string;
  product?: string;
  signature_required?: boolean;
  versioned_archive?: boolean;
  archive_name?: string;
};

export function parsePackagingTarget(value: unknown): PackagingTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("The packaging target is invalid.", 65);
  }
  const entry = value as Record<string, unknown>;
  const {
    type, platform, arch, format, product, signature_required, versioned_archive, archive_name,
  } = entry;
  if (
    Object.keys(entry).some(
      (key) =>
        ![
          "type", "platform", "arch", "format", "product", "signature_required",
          "versioned_archive", "archive_name",
        ].includes(key)
    ) ||
    (product !== undefined &&
      (typeof product !== "string" || !/^[A-Za-z][A-Za-z0-9-]*$/.test(product))) ||
    (signature_required !== undefined && typeof signature_required !== "boolean") ||
    (versioned_archive !== undefined && typeof versioned_archive !== "boolean") ||
    (versioned_archive === true && type !== "portable") ||
    (archive_name !== undefined &&
      (versioned_archive !== true ||
        typeof archive_name !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(archive_name))) ||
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
  if (type === "portable" && product === undefined) {
    throw new CliError("Portable packaging requires a product name.", 65);
  }
  const supportsSignature =
    ["exe", "dmg", "apk", "aab", "ipa"].includes(format) ||
    (type === "portable" && ["windows", "macos"].includes(platform));
  if (signature_required && !supportsSignature) {
    throw new CliError("The declared packaging format does not support required signing.", 65);
  }
  return {
    type,
    platform,
    arch,
    format,
    ...(typeof product === "string" ? { product } : {}),
    ...(typeof signature_required === "boolean" ? { signature_required } : {}),
    ...(typeof versioned_archive === "boolean" ? { versioned_archive } : {}),
    ...(typeof archive_name === "string" ? { archive_name } : {}),
  };
}

export function assertPackagingRunner(target: PackagingTarget, labels: string[]): void {
  const systems = new Set(
    labels.flatMap((label) => {
      const name = label.toLowerCase();
      if (/^windows(?:-|$)/.test(name)) return ["windows"];
      if (/^(ubuntu-|linux(?:-|$))/.test(name)) return ["linux"];
      if (/^macos(?:-|$)/.test(name)) return ["macos"];
      return [];
    })
  );
  const required = target.platform === "ios" ? "macos" : target.platform;
  if (
    systems.size !== 1 ||
    (required !== "any" && required !== "android" && !systems.has(required))
  ) {
    throw new CliError(
      "The resolved runner operating system does not match the packaging target.",
      65
    );
  }
}

export function nativeArchitectureValues(
  platform: string,
  arch: string
): readonly (number | string)[] {
  const value = nativeArchitectureMap[platform]?.[arch];
  if (typeof value === "number" || typeof value === "string") return [value];
  if (
    Array.isArray(value) &&
    value.every((item) => typeof item === "number" || typeof item === "string")
  ) {
    return value;
  }
  throw new CliError(
    "Native platform architecture mapping is missing from the packaging contract.",
    65
  );
}

export function nativeToolArchitectureValues(platform: string, arch: string): readonly string[] {
  const value = nativeToolArchitectureMap[platform]?.[arch];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  throw new CliError(
    "Native tool architecture mapping is missing from the packaging contract.",
    65
  );
}

export function resolvePackagingNames(target: unknown) {
  const { product, platform, arch, format, type, archive_name } = parsePackagingTarget(target);
  if (!product) {
    throw new CliError("A product name is required to derive packaging names.", 65);
  }
  const platformName = platform === "windows" ? "win" : platform;
  const command = product.toLowerCase();
  const executable = platform === "windows" ? `${command}.exe` : command;
  const launcher =
    platform === "macos" ? `${product}.app` : platform === "windows" ? `${product}.exe` : product;
  const suffix = type === "installer" ? "-setup" : type === "cli" ? "-cli" : "";
  const stem = `${product}${suffix}-${platformName}-${arch}`;
  return {
    productRoot: product,
    executable,
    launcher,
    command,
    cli: platform === "windows" ? `${command}.cmd` : command,
    archive: archive_name ?? `${stem}.${format}`,
  };
}
