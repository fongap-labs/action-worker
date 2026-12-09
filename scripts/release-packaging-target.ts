import { CliError } from "./runtime-command.ts";

const formats = {
  portable: {
    windows: ["zip"],
    linux: ["tar.gz"],
    macos: ["zip"],
  },
  installer: {
    windows: ["exe"],
    linux: ["appimage", "deb"],
    macos: ["dmg"],
    android: ["apk", "aab"],
    ios: ["ipa"],
  },
  plugin: {
    any: ["tgz"],
  },
  npm: {
    any: ["tgz"],
  },
  container: {
    linux: ["oci"],
  },
  worker: {
    any: ["zip", "tar.gz"],
  },
  cli: {
    windows: ["zip"],
    linux: ["tar.gz"],
    macos: ["tar.gz"],
  },
} as const;

export type PackagingTarget = {
  type: keyof typeof formats;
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
    !Object.hasOwn(formats, type) ||
    typeof platform !== "string" ||
    typeof arch !== "string" ||
    typeof format !== "string"
  ) {
    throw new CliError("The packaging target is invalid.", 65);
  }
  const platforms = formats[type as keyof typeof formats] as Record<string, readonly string[]>;
  if (
    !Object.hasOwn(platforms, platform) ||
    !platforms[platform]?.includes(format) ||
    !(platform === "any"
      ? arch === "any"
      : platform === "ios"
        ? arch === "arm64"
        : ["x64", "arm64"].includes(arch) ||
          ((platform === "macos" || platform === "android") && arch === "universal") ||
          (type === "container" && arch === "multi"))
  ) {
    throw new CliError("Packaging target combination is invalid.", 65);
  }
  return {
    type: type as keyof typeof formats,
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
