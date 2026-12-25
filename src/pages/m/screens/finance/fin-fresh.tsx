// ---------------------------------------------------------------------------
// "As at" line for the phone's finance reports (Phase 8, F8-B4). One line under
// the figures' header: a quiet "Updated 14:05" when the copy is current, a
// banner when it is a saved or stale copy being replaced. The wording and the
// timestamps come from freshnessOf (m-finance-lib.ts); this only draws them.
// ---------------------------------------------------------------------------
import { CloudOff, RefreshCw } from "lucide-react";
import { cachedAt } from "@/lib/cached-fetch";
import { staleCopyOf } from "@/lib/stale-refresh";
import { FinBanner } from "./fin-kit";
import { F } from "./fin-format";
import { freshnessOf } from "./fin-freshness";

export function FinFresh({ url, resp, updating, error }: { url: string | null; resp: unknown; updating?: boolean; error?: string | null }) {
  const f = freshnessOf({
    hasData: !!resp && typeof resp === "object" && (resp as { success?: boolean }).success !== false,
    fetchedAt: cachedAt(url),
    builtAt: (resp as { builtAt?: string } | null)?.builtAt ?? null,
    stale: staleCopyOf(resp),
    updating: !!updating,
    refreshFailed: !!error,
    // eslint-disable-next-line react-hooks/purity -- a clock reading for a caption, fresh on every render by design
    nowMs: Date.now(),
  });
  if (!f) return null;
  if (f.kind === "ok") return <div data-testid="fin-as-at" style={{ fontSize: 11.5, color: F.muted, textAlign: "right", padding: "0 4px" }}>{f.text}</div>;
  return <div data-testid="fin-as-at"><FinBanner tone={f.kind === "failed" ? "bad" : "warn"} icon={f.kind === "failed" ? CloudOff : RefreshCw} t={f.title} s={f.text} /></div>;
}
