// sign-out — the server half of signing out, kept import-free so the node tests load it directly.
export type SignOutOutcome = "signed-out" | "failed";

/**
 * Ask the server to end the session. Phase 12 B12-7: the phone no longer pretends it signed out when the server
 * could not be told. "signed-out" = the server ended the session (or already had: a 401 means no live session
 * remains). "failed" = the request threw or the server answered with an error, so the session cookie may still be
 * valid. `fetchFn` is injectable for the node tests.
 */
export async function requestServerSignOut(fetchFn: typeof fetch = fetch): Promise<SignOutOutcome> {
  try {
    const res = await fetchFn("/api/auth/logout", { method: "POST" });
    return res.ok || res.status === 401 ? "signed-out" : "failed";
  } catch {
    return "failed";
  }
}
