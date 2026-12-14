#!/usr/bin/env node
// Compatibility entry for callers that still reference the JavaScript path.
// The TypeScript module (run-pack.ts) owns the implementation.

import { pathToFileURL } from "node:url";

export * from "./run-pack.ts";
import { main } from "./run-pack.ts";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
