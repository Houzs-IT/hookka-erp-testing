// Every Claude call goes through here. Anthropic refuses requests from some
// regions (Hong Kong among them), and Pages runs in whichever data centre the
// user's ISP routes to. When the CLAUDE_FORWARDER service binding is present
// the call is made by claude-forwarder-worker, which is pinned to Singapore.
// Without the binding (tests, local dev) it calls Anthropic directly.
//
// `feature` names the caller in ai_usage_events (lib/ai-usage.ts), which is
// how the IT Hub splits Hookka's AI cost by module. Keep the names stable.

import { recordAiCall } from "./ai-usage";
import { currentTrial } from "./mcp-trial";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

// Shown to users when the key is unset. The app runs on Cloudflare Pages, so a
// plain `wrangler secret put` (Workers) sets nothing; staging reads the Preview
// environment. Callers match on the leading "ANTHROPIC_API_KEY not configured".
export const MISSING_ANTHROPIC_KEY_ERROR =
  "ANTHROPIC_API_KEY not configured. Add it as a Cloudflare Pages secret, then redeploy: " +
  "`npx wrangler pages secret put ANTHROPIC_API_KEY --project-name hookka-erp-testing --env preview` " +
  "for staging (`--env production` for production).";

let forwarder: Fetcher | undefined;

/** Called once per request from functions/api/[[route]].ts. */
export function setClaudeForwarder(f: Fetcher | undefined): void {
  forwarder = f;
}

export async function claudeFetch(init: RequestInit, feature: string): Promise<Response> {
  // The forwarder is no plain fetch: a change that is only tried stops here (mcp-trial.ts).
  const trial = currentTrial();
  if (trial) return trial.outside("claude");
  const res = await (forwarder ? forwarder.fetch(ANTHROPIC_URL, init) : fetch(ANTHROPIC_URL, init));
  recordAiCall(feature, init, res);
  return res;
}
