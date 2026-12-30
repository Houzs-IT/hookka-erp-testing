import type { Env } from "../worker";

// Per-env Hyperdrive routing (Option C, 2026-05-01).
//
// Cloudflare Pages locks BOTH `[[hyperdrive]]` and plaintext `[vars]`
// to wrangler.toml top-level once it's involved — confirmed
// 2026-05-02 by dashboard tooltips ("Bindings managed through
// wrangler.toml" + "Only Secrets can be managed via the Dashboard").
// `[env.preview.vars]` overrides are also silently ignored: a deploy
// of commit 2d60ab2 still returned env="production" from /api/health.
//
// So neither dashboard nor [env.preview.*] can flip ENVIRONMENT per
// deploy. The only reliable runtime signal is the request hostname —
// production is `hookka-erp-testing.pages.dev` exactly; preview deploys
// are `<commit-hash>.hookka-erp-testing.pages.dev` or
// `<branch-alias>.hookka-erp-testing.pages.dev`. Detect from there.
//
// Exception (2026-09-23): PR canaries (`canary-<PR>.…`) use the PRODUCTION
// DB. On staging data a canary could not answer "are the real figures right"
// (canary-490, dashboard revenue). A canary write is a real prod write, and
// its runtime self-apply DDL runs against prod too.
export function isPreviewHostname(requestUrl: string): boolean {
  try {
    const host = new URL(requestUrl).hostname.toLowerCase();
    if (host === "hookka-erp-testing.pages.dev") return false; // prod
    if (host.startsWith("canary-")) return false; // PR canary → prod DB
    if (host.endsWith(".hookka-erp-testing.pages.dev")) return true; // preview
    return false; // custom domain → treat as prod
  } catch {
    return false;
  }
}

/**
 * A test address without its own database gets none (worker.ts then answers with
 * that error). It never falls back to the live one.
 */
export function pickDbUrl(env: Env["Bindings"], requestUrl: string): string | undefined {
  if (isPreviewHostname(requestUrl)) return env.HYPERDRIVE_STAGING?.connectionString;
  return env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
}
