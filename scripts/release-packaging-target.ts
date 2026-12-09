import { CliError } from "./runtime-command.ts";

const formats = {
  "portable": {
    "windows": [
      "zip"
    ],
    "linux": [
      "tar.gz"
    ],
    "macos": [
      "zip"
    ]
  },
  "installer": {
    "windows": [
      "exe",
      "msi"
    ],
    "linux": [
      "appimage",
      "deb",
      "rpm"
    ],
    "macos": [
      "dmg"
    ],
    "android": [
      "apk",
      "aab"
    ],
    "ios": [
      "ipa"
    ]
  },
  "plugin": {
    "any": [
      "zip",
      "tar.gz"
    ]
  },
  "npm": {
    "any": [
      "tgz"
    ]
  },
  "container": {
    "linux": [
      "oci"
    ]
  },
  "worker": {
    "any": [
      "zip",
      "tar.gz"
    ]
  },
  "cli": {
    "windows": [
      "zip",
      "exe"
    ],
    "linux": [
      "tar.gz",
      "binary"
    ],
    "macos": [
      "tar.gz",
      "binary"
    ]
  }
} as const;

export type PackagingTarget = {
  type: keyof typeof formats;
  platform: string;
  arch: string;
  format: string;
};

export function parsePackagingTarget(value: unknown): PackagingTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("The packaging target is invalid.", 65);
  }
  const entry = value as Record<string, unknown>;
  const { type, platform, arch, format } = entry;
  if (
    Object.keys(entry).length !== 4 ||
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
      : ["x64", "arm64"].includes(arch) || (platform === "macos" && arch === "universal"))
  ) {
    throw new CliError("Packaging target combination is invalid.", 65);
  }
  return { type: type as keyof typeof formats, platform, arch, format };
}
