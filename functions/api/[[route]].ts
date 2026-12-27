// ---------------------------------------------------------------------------
// Pages Functions entry — catch-all route for /api/*
//
// Cloudflare Pages serves the Vite SPA from /dist and forwards any request
// matching /api/* to this file. We hand the request off to the Hono app.
// ---------------------------------------------------------------------------
import app from "../../src/api/worker";
import { setClaudeForwarder } from "../../src/api/lib/claude-fetch";
import { answerFromReview, forgetReview, type ReviewBinding } from "../../src/api/lib/review-route";

// Bindings type — D1 + env vars exposed to the Worker at runtime.
// Extend this as we add KV, R2, secrets, etc.
export interface Env {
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
  const review = ctx.env.REVIEW_APP && (await answerFromReview(ctx.env.REVIEW_APP, ctx.request as unknown as Request));
  if (review) return review as unknown as Awaited<ReturnType<PagesFunction>>;
  setClaudeForwarder(ctx.env.CLAUDE_FORWARDER);
  if (!ctx.env.REVIEW_APP) return app.fetch(ctx.request, ctx.env, ctx);
  const answer = await app.fetch(ctx.request, ctx.env, ctx);
  return forgetReview(ctx.request as unknown as Request, answer as unknown as Response) as unknown as typeof answer;
};
