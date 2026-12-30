// Tells Houzs Connect (the company chat) that a Hookka account's password
// changed, or that the account was switched off, so Connect can end its own
// sign-in for that person. Same key as /api/connect/verify-login, the other way
// round. It never makes the person wait and never fails their action.
import type { Context } from "hono";
import type { Env } from "../worker";

export const CONNECT_BASE_URL = "https://chat.houzscentury.com";
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function tellConnectPasswordChanged(c: Context<Env>, email: string | null | undefined): Promise<void> {
  const key = (c.env?.CONNECT_LOGIN_KEY ?? "").trim();
  if (!key || !email || LOCAL.has(new URL(c.req.url).hostname)) return;
  const base = (c.env.CONNECT_BASE_URL ?? "").trim() || CONNECT_BASE_URL;
  const sent = fetch(`${base.replace(/\/+$/, "")}/api/erp/password-changed`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(10_000),
  })
    .then((res) => {
      if (!res.ok) console.warn(`[connect] password-changed answered ${res.status}`);
    })
    .catch((e) => console.warn("[connect] password-changed could not be sent:", e instanceof Error ? e.message : String(e)));
  try {
    c.executionCtx.waitUntil(sent);
  } catch {
    // No execution context (a script or a test): the request is on its way regardless.
  }
}
