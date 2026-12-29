// The sign-in behind the scanned warehouse pages (/r/ rack, /p/ packing
// sticker): the worker app session, else the office one, and the way back.
import { useNavigate } from "react-router-dom";
import { clearWorkerAuth, getWorkerToken } from "@/layouts/WorkerLayout";
import { clearAuth } from "@/lib/auth";

// The worker app session, when this phone has one.
export function workerHeader(): Record<string, string> {
  const token = getWorkerToken();
  return token ? { "X-Worker-Token": token } : {};
}

/** A page's summary, asked as whoever is signed in on this phone. */
export async function askSignedIn<T extends { signedInAs?: string | null }>(url: string): Promise<{ r: Response; j: T }> {
  const ask = async () => {
    const r = await fetch(url, { cache: "no-store", headers: workerHeader() });
    const j = (await r.json().catch(() => ({}))) as T;
    return { r, j };
  };
  const first = await ask();
  // The worker session on this phone has ended: forget it and ask again, so
  // an office session on the same phone still counts.
  if (first.r.ok && !first.j.signedInAs && getWorkerToken()) {
    clearWorkerAuth();
    return ask();
  }
  return first;
}

export function useScanSignIn(returnTo: string) {
  const navigate = useNavigate();
  const goSignIn = (page: "/worker/login" | "/login") => {
    // The server says this office account cannot act (ended, or no right): drop
    // the remembered copy, or the sign-in page sends straight back here.
    if (page === "/login") clearAuth();
    navigate(`${page}?next=${encodeURIComponent(returnTo)}`);
  };
  const changeUser = async () => {
    const headers = workerHeader();
    if (headers["X-Worker-Token"]) {
      await fetch("/api/worker-auth/logout", { method: "POST", headers }).catch(() => undefined);
      clearWorkerAuth();
    }
    goSignIn("/worker/login");
  };
  return { goSignIn, changeUser };
}
