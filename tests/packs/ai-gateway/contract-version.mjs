// Feature detection lets the trusted pack enforce newer gateway contracts as soon as a
// target adopts them while still supporting the currently deployed production branch.
// Probes use observable public behavior instead of private field or source-string matches.
import * as theme from "#target/src/dashboard/theme.ts";
import { loadPoliciesConfig } from "#target/src/config/policies.ts";
import { trackStreamResponse } from "#target/src/stream/track.ts";

const builtInPolicy = loadPoliciesConfig({}).default ?? {};
export const defaultTier2Cap = "tier2DefaultAttempts" in builtInPolicy;
if (defaultTier2Cap && builtInPolicy.tier2DefaultAttempts !== 1) {
  throw new Error(`Unexpected default Tier 2 attempt cap: ${builtInPolicy.tier2DefaultAttempts}`);
}

let chatDoneOutcome = null;
const done = new TextEncoder().encode("data: [DONE]\n\n");
const probe = trackStreamResponse(
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(done);
        controller.close();
      },
    }),
    { status: 200 },
  ),
  {
    idleTimeoutMs: 0,
    completionMarker: /data:\s*\[DONE\]\s*(?:\r?\n|$)/,
    protocol: "openai_chat",
    onSuccess: () => {
      chatDoneOutcome ??= "success";
    },
    onFailure: () => {
      chatDoneOutcome ??= "failure";
    },
    onNeutral: () => {},
    onStreamStart: () => {},
    onStreamEnd: () => {},
  },
);
await probe.arrayBuffer();
export const missingFinishReasonContract = chatDoneOutcome === "failure";
export const squareBrandLogo = typeof theme.BRAND_LOGO_SVG === "string";
export const pngBrandLogo = "BRAND_LOGO_DATA_URL" in theme || "BRAND_FAVICON_DATA_URL" in theme;
