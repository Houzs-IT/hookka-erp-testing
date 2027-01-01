// ---------------------------------------------------------------------------
// Pages Functions entry — catch-all route for /api/*
//
// Cloudflare Pages serves the Vite SPA from /dist and forwards any request
// matching /api/* to this file. We hand the request off to the Hono app.
// ---------------------------------------------------------------------------
import app from "../../src/api/worker";
import { setClaudeForwarder } from "../../src/api/lib/claude-fetch";
import { afterTick, systemUpgradeGate, type AskApp } from "../../src/api/lib/system-upgrade-gate";
import type { UpgradeEnv } from "../../src/api/lib/system-upgrade";
import { scopeEnv } from "../../src/api/lib/site-scope";
import { answerFromReview, forgetReview, type ReviewBinding } from "../../src/api/lib/review-route";

// Bindings type — D1 + env vars exposed to the Worker at runtime.
// Extend this as we add KV, R2, secrets, etc.
export interface Env extends UpgradeEnv {
  DB: D1Database;
  ENVIRONMENT: string;
  API_CORS_ORIGIN: string;
  // Wired by wrangler.toml [vars]; consumed by src/api/worker.ts onError
  // → reportWorkerError() (which dynamic-imports toucan-js). Optional so
  // local `wrangler pages dev` without the var set still type-checks.
  SENTRY_DSN?: string;
  // Service binding to claude-forwarder-worker (wrangler.toml [[services]]).
  CLAUDE_FORWARDER?: Fetcher;
  // The store-review copy (review-worker/, docs/STORE-REVIEW-COPY.md). Not bound:
  // every request is served here.
  REVIEW_APP?: ReviewBinding;
}

export const onRequest: PagesFunction<Env> = async (ctx) => {
  const request = ctx.request as unknown as Request;
  // Here and not only in the app: the gate and the app's pages read the same kept things.
  const env = scopeEnv(ctx.env, request.url);
  const askApp: AskApp = async (r) => (await app.fetch(r, env, ctx)) as unknown as Response;
  // The maintenance switch (docs/MAINTENANCE-SWITCH.md). A fault in it never closes the system.
  const closed = await systemUpgradeGate({ request, env, keepAlive: (work) => ctx.waitUntil(work), askApp })
    .catch((e: unknown) => void console.error("[system-upgrade] the gate failed, letting the request through:", e));
  if (closed) return closed as unknown as Awaited<ReturnType<PagesFunction>>;
  const review = ctx.env.REVIEW_APP && (await answerFromReview(ctx.env.REVIEW_APP, request));
  if (review) return review as unknown as Awaited<ReturnType<PagesFunction>>;
  setClaudeForwarder(ctx.env.CLAUDE_FORWARDER);
  const answer = await app.fetch(ctx.request, env, ctx);
  await afterTick(request, env, answer as unknown as Response, askApp);
  if (!ctx.env.REVIEW_APP) return answer;
  return forgetReview(request, answer as unknown as Response) as unknown as typeof answer;
};
