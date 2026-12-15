// rack-qr-tokens.ts — fetch the public QR token for each rack before printing.
//
// HK-02 (security audit 2026-12-15): a rack QR used to encode `/r/<rack id>`,
// and the id ("Rack 1", "Rack 2", …) was the only credential for the no-login
// rack scan page. The page now resolves a rack only by a random 64-hex token
// that the authed POST /api/warehouse/rack-qr-tokens mints on first print.
// Every rack-QR print / download path goes through here, then encodes
// rackScanUrl(token).

/** Rack id → public QR token. Racks the server could not resolve are absent. */
export async function fetchRackQrTokens(
  rackIds: string[],
): Promise<Record<string, string>> {
  const ids = [...new Set(rackIds.filter(Boolean))];
  if (ids.length === 0) return {};
  const res = await fetch("/api/warehouse/rack-qr-tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rackIds: ids }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    tokens?: Record<string, string>;
    error?: string;
  };
  if (!res.ok || !json.success || !json.tokens) {
    throw new Error(json.error || "Could not prepare the rack QR codes");
  }
  return json.tokens;
}

/** One rack's token, or null when it could not be minted. */
export async function fetchRackQrToken(rackId: string): Promise<string | null> {
  const tokens = await fetchRackQrTokens([rackId]);
  return tokens[rackId] ?? null;
}
