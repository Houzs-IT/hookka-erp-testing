// Public packing-sticker → RACK assignment page — opened by a storekeeper
// scanning the QR printed on a Packing (FG) sticker (/p/<token>).
// Intentionally standalone (no dashboard / worker-portal chrome), mobile-first,
// Anyone holding the sticker may read the piece and its rack; setting or
// clearing the rack needs a worker app or office sign-in, and sign-in comes back
// to this sticker. Mirrors the /d/:token (do-scan) and /r/:rackId (rack-scan)
// pages' mounting + visual style.
//
// This is the ITEM→RACK direction. It exists because the Packing-sticker QR used
// to deep-link into /worker/scan — a Worker-Portal page that bounces anyone
// without a PIN to the login screen — so a storekeeper scanning the sticker was
// blocked from doing the one thing they wanted: tell the system which rack the
// piece went onto.
//
// Flow:
//   1. On mount, GET the piece summary (PO no., SO no., WIP description, current
//      rack) + the warehouse rack catalog.
//   2. Pick a rack from the dropdown (natural-sorted like worker/scan.tsx), or
//      pick "— Clear rack —" to remove it.
//   3. Save POSTs the rack as the signed-in person (lib/scan-session.ts).

import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  MapPin,
  PackageCheck,
} from "lucide-react";
import { csrfHeaders } from "@/lib/csrf";
import { fill } from "@/lib/scan/rack-said";
import { useT } from "@/lib/worker-i18n";
import { askSignedIn, useScanSignIn, workerHeader } from "@/lib/scan-session";
import { SignInCard, SignedInBar } from "@/components/scan-sign-in";

// ── Backend shape (API contract — see routes/public-rack-write.ts) ─────────
type RackOption = { rack: string; occupied: boolean };
type PieceSummary = {
  poNo: string;
  salesOrderNo: string;
  description: string;
  rackingNumber: string;
  racks: RackOption[];
  // Who the server will record for a change; null = nobody is signed in.
  signedInAs?: string | null;
  noPermission?: boolean;
};

// Sentinel for the "clear the rack" dropdown option — distinct from a real
// rack value (which is never empty in the catalog) and from "not chosen".
const CLEAR = "__CLEAR__";

export default function StickerRackPage() {
  const { token } = useParams();
  const t = useT();
  const { goSignIn, changeUser } = useScanSignIn(`/p/${token ?? ""}${window.location.search}`);

  // ── Piece summary (mount fetch) ──────────────────────────────────────────
  const [summary, setSummary] = useState<PieceSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<"scan.notFoundTitle" | "scan.noLineTitle" | null>(null);

  // ── Rack selection + save ───────────────────────────────────────────────
  // selected: "" = nothing chosen yet, CLEAR = remove rack, else a rack value.
  const [selected, setSelected] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  // ── Mount: load the piece summary + rack catalog ─────────────────────────
  // No synchronous setState before the first await — `loading` starts true and
  // every write lands in the async continuation (matches do-scan / rack-scan).
  const load = useCallback(async () => {
    if (!token) return;
    try {
      const { r, j } = await askSignedIn<{
        success?: boolean;
        data?: PieceSummary;
        signedInAs?: string | null;
        noPermission?: boolean;
      }>(`/api/public/rack-write/${encodeURIComponent(token)}`);
      setLoadError(null);
      if (!r.ok || !j.success || !j.data) {
        setSummary(null);
        setLoadError(r.status === 404 ? "scan.notFoundTitle" : "scan.noLineTitle");
      } else {
        // Natural-sort the rack picker (Rack 1, 2, 3 … 10 — not lexical) just
        // like the worker scan page.
        const racks = [...(j.data.racks ?? [])].sort((a, b) =>
          a.rack.localeCompare(b.rack, undefined, { numeric: true }),
        );
        setSummary({ ...j.data, racks, signedInAs: j.signedInAs ?? null, noPermission: j.noPermission === true });
        // Pre-select the current rack so the picker reflects reality.
        setSelected(j.data.rackingNumber || "");
      }
    } catch {
      setSummary(null);
      setLoadError("scan.noLineTitle");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch on mount (public page, no session deps); same pattern as do-scan.tsx / rack-scan.tsx
    void load();
  }, [load]);

  // ── Save the rack onto THIS piece ───────────────────────────────────────
  const handleSave = useCallback(async () => {
    if (!token || saving || !summary) return;
    if (selected === "") return; // nothing chosen
    // CLEAR sends an empty string (the backend treats "" as clear-the-rack).
    const rackingNumber = selected === CLEAR ? "" : selected;
    setSaving(true);
    setSaveError(false);
    try {
      const r = await fetch(
        `/api/public/rack-write/${encodeURIComponent(token)}/rack`,
        {
          method: "POST",
          // csrfHeaders: an office session carries a cookie and the backend
          // requires the echo; a worker session sends its token.
          headers: csrfHeaders(workerHeader()),
          body: JSON.stringify({ rackingNumber }),
        },
      );
      const j = (await r.json().catch(() => ({}))) as {
        success?: boolean;
        data?: { rackingNumber?: string };
        code?: string;
      };
      // The session ended since the page loaded: show the sign-in card.
      if (j.code === "SIGN_IN_REQUIRED") {
        await load();
        return;
      }
      if (!r.ok || !j.success) {
        setSaveError(true);
        return;
      }
      const saved = j.data?.rackingNumber ?? "";
      setDoneMsg(`✓ ${saved ? fill(t("scan.rackSaved"), { rack: saved }) : t("sticker.cleared")}`);
      // Reflect the new rack in the summary header.
      setSummary((s) => (s ? { ...s, rackingNumber: saved } : s));
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }, [token, saving, summary, selected, load, t]);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-[#F0ECE9]">
      {/* Header — mirrors the DO/rack-scan dark bar. */}
      <header className="bg-[#1F1D1B] text-white">
        <div className="max-w-xl mx-auto px-4 py-5 flex items-center gap-3">
          <div className="h-9 w-9 rounded bg-[#6B5C32] flex items-center justify-center">
            <MapPin className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold leading-relaxed">{t("scan.chooseRack")}</h1>
            <p className="text-xs text-gray-400">HOOKKA INDUSTRIES</p>
          </div>
        </div>
      </header>

      <main className="max-w-xl mx-auto px-4 py-6 space-y-4 pb-12">
        {loading && (
          <div className="rounded-xl bg-white p-8 text-center shadow-sm border border-[#E6E0D9]">
            <div className="h-8 w-8 mx-auto rounded-full border-4 border-[#6B5C32] border-t-transparent animate-spin" />
            <p className="mt-3 text-sm text-gray-500">{t("common.loading")}</p>
          </div>
        )}

        {!loading && loadError && (
          <div className="rounded-xl bg-white p-6 shadow-sm border border-[#E8B2A1]">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-6 w-6 text-[#9A3A2D] shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-[#9A3A2D]">{t(loadError)}</p>
                {loadError === "scan.notFoundTitle" && <p className="mt-1 text-sm leading-relaxed text-[#9A3A2D]">{t("scan.notFoundBody")}</p>}
              </div>
            </div>
            {loadError === "scan.noLineTitle" && (
              <button type="button" onClick={() => void load()} className="mt-3 min-h-12 w-full rounded-xl border border-[#E8B2A1] font-bold text-[#9A3A2D]">
                {t("scan.tryAgain")}
              </button>
            )}
          </div>
        )}

        {!loading && summary && (
          <>
            {/* Piece header card — what is being racked (no prices). */}
            <div className="rounded-xl bg-[#1F1D1B] text-white p-4 shadow-sm">
              <p className="text-xl font-bold leading-snug">
                {summary.description || summary.poNo}
              </p>
              {(summary.poNo || summary.salesOrderNo) && (
                <p className="mt-1 text-sm font-semibold">{summary.poNo || summary.salesOrderNo}</p>
              )}
              <p className="mt-1 text-sm leading-relaxed text-gray-300">
                {summary.rackingNumber ? fill(t("sticker.now"), { rack: summary.rackingNumber }) : t("sticker.none")}
              </p>
            </div>

            {summary.signedInAs ? (
              <>
                <SignedInBar name={summary.signedInAs} onChangeUser={() => void changeUser()} />

                {/* Success banner (last save). */}
                {doneMsg && (
                  <div className="rounded-xl bg-[#4F7C3A] text-white p-5 text-center shadow-sm">
                    <CheckCircle2 className="h-12 w-12 mx-auto" strokeWidth={2.5} />
                    <p className="text-lg font-bold mt-2">{doneMsg}</p>
                  </div>
                )}

                {/* Rack picker + Save. */}
                <div className="rounded-xl bg-white shadow-sm border border-[#E6E0D9] p-4 space-y-3">
                  <label
                    htmlFor="rack-select"
                    className="block text-base font-bold text-[#1F1D1B]"
                  >
                    {t("scan.chooseRack")}
                  </label>
                  <select
                    id="rack-select"
                    value={selected}
                    onChange={(e) => {
                      setSelected(e.target.value);
                      setDoneMsg(null);
                    }}
                    className="w-full rounded-xl border border-[#E6E0D9] bg-white px-3 py-3 text-base text-[#1F1D1B] focus:outline-none focus:ring-2 focus:ring-[#6B5C32]"
                  >
                    <option value="">…</option>
                    {summary.racks.map((r) => (
                      <option key={r.rack} value={r.rack}>
                        {r.rack}
                        {r.occupied ? ` ${t("scan.rackInUse")}` : ""}
                      </option>
                    ))}
                    {/* Clear is offered only when a rack is currently set. */}
                    {summary.rackingNumber && (
                      <option value={CLEAR}>{t("sticker.clear")}</option>
                    )}
                  </select>

                  {saveError && <p role="alert" className="text-sm font-semibold leading-relaxed text-[#9A3A2D]">{t("scan.rackNotSaved")}</p>}

                  <button
                    type="button"
                    disabled={selected === "" || saving}
                    onClick={() => void handleSave()}
                    className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-[#9C6F1E] px-4 py-3 text-lg font-bold text-white shadow-sm active:bg-[#835D19] disabled:opacity-50"
                  >
                    {saving ? (
                      <span className="h-5 w-5 rounded-full border-2 border-current border-t-transparent animate-spin" />
                    ) : (
                      <PackageCheck className="h-5 w-5" />
                    )}
                    {t("common.save")}
                  </button>
                </div>
              </>
            ) : (
              <SignInCard
                title={t("sticker.signInTitle")}
                body={summary.noPermission ? t("sticker.noPermission") : t("sticker.signInBody")}
                onSignIn={goSignIn}
              />
            )}

            <p className="text-center text-xs leading-relaxed text-gray-500">{t("rack.otherChanges")}</p>
          </>
        )}
      </main>
    </div>
  );
}
