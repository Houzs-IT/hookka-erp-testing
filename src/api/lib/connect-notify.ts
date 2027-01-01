// Tells Houzs Connect (the company chat) that a Hookka account's password
// changed, or that the account was switched off, so Connect can end its own
// sign-in for that person. Same key as /api/connect/verify-login, the other way
// round. It never makes the person wait and never fails their action.
//
// A notice the chat did not accept stays in KV, and the five-minute mail job sends
// it again until it is accepted: otherwise that person stays signed in there.
import type { Context } from "hono";
import type { Env } from "../worker";

export const CONNECT_BASE_URL = "https://chat.houzscentury.com";
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NOTICE = "connect-notice:";
/** The first try has its own 10 seconds; the job must not send next to it. */
const FIRST_TRY_MS = 60_000;
const PER_RUN = 20;

type NotifyEnv = { CONNECT_LOGIN_KEY?: string; CONNECT_BASE_URL?: string; SESSION_CACHE?: KVNamespace };
type Notice = { email: string; at: string };

async function send(env: NotifyEnv, email: string): Promise<boolean> {
  const key = (env.CONNECT_LOGIN_KEY ?? "").trim();
  const base = (env.CONNECT_BASE_URL ?? "").trim() || CONNECT_BASE_URL;
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/api/erp/password-changed`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn(`[connect] password-changed answered ${res.status}`);
    // 400 = not an address the chat can know: nobody is signed in with it, and asking again changes nothing.
    return res.ok || res.status === 400;
  } catch (e) {
    console.warn("[connect] password-changed could not be sent:", e instanceof Error ? e.message : String(e));
    return false;
  }
}

const quietly = (run: Promise<unknown> | undefined) =>
  Promise.resolve(run).catch((e) => console.warn("[connect] notice not kept:", e instanceof Error ? e.message : String(e)));

async function keepAndSend(env: NotifyEnv, email: string): Promise<void> {
  const kv = env.SESSION_CACHE;
  const id = `${NOTICE}${crypto.randomUUID()}`;
  await quietly(kv?.put(id, JSON.stringify({ email, at: new Date().toISOString() } satisfies Notice)));
  if (await send(env, email)) await quietly(kv?.delete(id));
}

export async function tellConnectPasswordChanged(c: Context<Env>, email: string | null | undefined): Promise<void> {
  if (!(c.env?.CONNECT_LOGIN_KEY ?? "").trim() || !email || LOCAL.has(new URL(c.req.url).hostname)) return;
  const sent = keepAndSend(c.env, email);
  try {
    c.executionCtx.waitUntil(sent);
  } catch {
    // No execution context (a script or a test): the request is on its way regardless.
  }
}

/** Every notice the chat has not accepted yet, oldest first. */
export async function waitingNotices(kv: KVNamespace): Promise<(Notice & { id: string })[]> {
  const { keys } = await kv.list({ prefix: NOTICE });
  const read = await Promise.all(keys.map(async ({ name }) => ({ id: name, v: await kv.get<Notice>(name, "json") })));
  return read
    .flatMap(({ id, v }) => (v?.email && v.at ? [{ id, email: v.email, at: v.at }] : []))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** The five-minute retry. Never throws. */
export async function resendNotices(env: NotifyEnv, nowMs = Date.now()): Promise<{ sent: number; waiting: number }> {
  const out = { sent: 0, waiting: 0 };
  const kv = env.SESSION_CACHE;
  if (!kv) return out;
  try {
    const due = (await waitingNotices(kv)).filter((n) => nowMs - Date.parse(n.at) >= FIRST_TRY_MS);
    out.waiting = due.length;
    if (!(env.CONNECT_LOGIN_KEY ?? "").trim()) return out;
    let refused = 0;
    for (const n of due.slice(0, PER_RUN)) {
      if (!(await send(env, n.email))) {
        // The chat is not answering: the rest waits for the next run.
        if (++refused >= 3) break;
        continue;
      }
      await kv.delete(n.id);
      out.sent++;
      out.waiting--;
    }
  } catch (e) {
    console.warn("[connect] waiting notices not read:", e instanceof Error ? e.message : String(e));
  }
  return out;
}
