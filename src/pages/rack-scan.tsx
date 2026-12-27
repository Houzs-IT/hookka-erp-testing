// Public rack page, /r/<rackId>: opened by scanning the QR on a rack with the
// phone's own camera. Anyone may see what is on the rack; putting boxes on it needs
// a worker app or office sign-in, and the sign-in comes back to this rack.
//
// One button opens the camera and it stays open: sticker after sticker goes into
// the list, one tap puts them on the rack, and with the QR of the next rack it goes
// on there (owner 2026-12-27). Every sticker is one box, so it counts once; a box
// that stands on another rack is moved. The list itself is lib/scan/rack-list.ts,
// the same as on the worker's Scan page.

import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { AlertTriangle, Boxes, Camera, ChevronDown, ChevronUp, PackageCheck, Trash2 } from "lucide-react";
import { ScanOverlay } from "@/components/scan-overlay";
import { SignedInBar, SignInCard } from "@/components/scan-sign-in";
import { csrfHeaders } from "@/lib/csrf";
import { parseRackQr } from "@/lib/qr-utils";
import { RACK_STOCK_IN_MAX } from "@/lib/rack-stock-in-limit";
import { askSignedIn, useScanSignIn, workerHeader } from "@/lib/scan-session";
import { boxesToSend, type Box, type Post, type RackEvent } from "@/lib/scan/rack-list";
import { useRackList } from "@/lib/scan/use-rack-list";
import { useScanCamera } from "@/lib/scan/use-scan-camera";
import { noCameraText, type Said } from "@/lib/scan/words";
import { useT } from "@/lib/worker-i18n";

/** What is on the rack now (routes/public-rack-qr.ts). */
interface Summary {
  rackId: string;
  rackLabel: string;
  itemCount: number;
  items?: { description: string; salesOrderNo: string; customerName: string; customerPO: string; stockedInDate: string }[];
  /** Who is recorded for a stock-in; null = nobody is signed in. */
  signedInAs: string | null;
  /** Signed in to the office, but not allowed to stock in. */
  noPermission: boolean;
}

const urlOf = (rackId: string) => `/api/public/rack-qr/${encodeURIComponent(rackId)}`;
const NO_RACK = "This rack is not in the system. Ask the Hookka office for a new rack QR.";
const NO_LINE = "No internet connection. Please try again.";

async function post(rackId: string, boxes: Box[]): Promise<Post> {
  const res = await fetch(`${urlOf(rackId)}/stock-in`, {
    method: "POST",
    headers: csrfHeaders(workerHeader()), // the phone of somebody signed in to the office sends its cookie along
    body: JSON.stringify({ items: boxesToSend(boxes) }),
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; gone?: number[] };
  return { ok: res.ok && !!j.ok, error: j.error, gone: j.gone };
}

function saidOf(e: RackEvent): Said {
  switch (e.what) {
    case "added":
      return { tone: "ok", text: `Added: ${e.name}${e.from ? `\nNow in ${e.from}, will move here` : ""}` };
    case "already":
      return { tone: "again", text: `Already in the list${e.name ? `\n${e.name}` : ""}` };
    case "here":
      return { tone: "again", text: `Already in this rack${e.from ? ` (${e.from})` : ""}\n${e.name}` };
    case "saved":
      return { tone: "ok", text: `✓ ${e.n} put on ${e.rack || "the rack"}\nScan the next rack, or more boxes.` };
    case "failed":
      return { tone: "no", text: e.error || "Could not stock in. Please try again." };
    case "boxGone":
      return { tone: "no", text: `Not saved yet. No longer in the system, so taken off the list:\n${e.names.join("\n")}\nScan its sticker again, then tap Stock In.` };
    case "unknown":
      return { tone: "no", text: "Not recognised. Scan the sticker on the box." };
    case "noRack":
      return { tone: "no", text: NO_RACK };
    case "full":
      return { tone: "no", text: `The list is full (${RACK_STOCK_IN_MAX}). Tap Stock In, then carry on scanning.` };
    case "noLine":
      return { tone: "no", text: `${NO_LINE}\nThe scanned boxes stay in the list.` };
  }
}
const ON_PAGE: Record<Said["tone"], string> = {
  ok: "border-[#BFD3B2] bg-[#EFF5EA] text-[#3B5E2B]",
  again: "border-[#E8D3A1] bg-[#FBF1DF] text-[#7A5610]",
  no: "border-[#E8B2A1] bg-white text-[#9A3A2D]",
};

export default function RackScanPage() {
  const { rackId = "" } = useParams();
  const t = useT();
  const { list, state } = useRackList("hookka.rackList.page", post);
  const { rack, next, boxes, saving, last } = state;
  const [racks, setRacks] = useState<Record<string, Summary>>({});
  const [loadError, setLoadError] = useState("");
  const [noCamera, setNoCamera] = useState("");
  const [showContents, setShowContents] = useState(true);

  const openRack = (id: string) => list.open({ id, name: racks[id]?.rackLabel ?? "" });
  const camera = useScanCamera({
    many: true,
    onCode(raw) {
      const other = parseRackQr(raw);
      return other ? openRack(other) : list.read(raw);
    },
    onNoCamera: (refused) => setNoCamera(noCameraText(refused)),
  });
  const scan = () => {
    setNoCamera("");
    void camera.start();
  };

  const load = useCallback(
    async (id: string) => {
      try {
        const { r: res, j } = await askSignedIn<Partial<Summary> & { error?: string }>(urlOf(id));
        if (res.ok && j.rackId) {
          const got = { rackId: id, rackLabel: j.rackLabel || id, itemCount: j.itemCount ?? 0, items: j.items ?? [], signedInAs: j.signedInAs ?? null, noPermission: j.noPermission === true };
          setLoadError("");
          setRacks((all) => ({ ...all, [id]: got }));
          return list.name(id, got.rackLabel);
        }
        if (res.status !== 404) return setLoadError(j.error || NO_LINE);
        setLoadError(NO_RACK);
        list.gone(id);
      } catch {
        setLoadError(NO_LINE);
      }
    },
    [list],
  );

  // The rack of the address. Boxes still waiting for another one: the page asks first.
  useEffect(() => {
    if (rackId) list.open({ id: rackId, name: "" });
  }, [rackId, list]);
  const openId = rack?.id;
  const nextId = next?.id;
  const tried = last?.what === "saved" || last?.what === "failed" ? last : null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetches; every write comes after the answer
    if (openId) void load(openId);
  }, [openId, tried, load]); // after a save: what is on it now, and is anybody still signed in
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
    if (nextId) void load(nextId);
  }, [nextId, load]);

  const summary = openId ? racks[openId] : undefined;
  const said = last && saidOf(last);
  const n = boxes.length;

  // Nobody signed in: the scanned boxes stay in the list, the page asks for the sign-in.
  const stranger = !!summary && !summary.signedInAs;
  const { stop } = camera;
  useEffect(() => {
    if (stranger) stop();
  }, [stranger, stop]);
  const { goSignIn, changeUser } = useScanSignIn(`/r/${openId ?? rackId}`);

  return (
    <div className="min-h-screen bg-[#F0ECE9]">
      <header className="bg-[#1F1D1B] text-white">
        <div className="mx-auto flex max-w-xl items-center gap-3 px-4 py-5">
          <div className="flex h-9 w-9 items-center justify-center rounded bg-[#6B5C32]">
            <Boxes className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold leading-tight">Rack Stock-In</h1>
            <p className="text-xs text-gray-400">HOOKKA INDUSTRIES</p>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-xl space-y-4 px-4 py-6 pb-12">
        {!summary && !loadError && (
          <div className="rounded-xl border border-[#E6E0D9] bg-white p-8 text-center shadow-sm">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-[#6B5C32] border-t-transparent" />
            <p className="mt-3 text-sm text-gray-500">Looking up rack...</p>
          </div>
        )}

        {!summary && loadError && (
          <div role="alert" className="space-y-3 rounded-xl border border-[#E8B2A1] bg-white p-6 text-[#9A3A2D] shadow-sm">
            <p className="flex items-start gap-3 font-semibold">
              <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0" />
              {loadError}
            </p>
            <button type="button" onClick={() => (openId ? void load(openId) : openRack(rackId))} className="min-h-12 w-full rounded-xl border border-[#E8B2A1] font-bold">
              Try again
            </button>
          </div>
        )}

        {stranger && <SignInCard title={t("rack.signInTitle")} body={summary?.noPermission ? t("rack.noPermission") : t("rack.signInBody")} onSignIn={goSignIn} />}

        {next && !stranger ? (
          // The next rack was scanned while boxes still wait for this one.
          <div role="alert" className="space-y-3 rounded-xl border border-[#E8D3A1] bg-[#FBF1DF] p-4 text-[#7A5610] shadow-sm">
            <p className="text-lg font-bold">
              {n} item{n === 1 ? " was" : "s were"} scanned for {rack?.name || "the rack before"}, not saved yet.
            </p>
            {said && <p className="whitespace-pre-line text-sm font-semibold text-[#9A3A2D]">{said.text}</p>}
            <button type="button" disabled={saving} onClick={() => void list.saveThenNext().then((went) => went && scan())} className="min-h-14 w-full rounded-xl bg-[#9C6F1E] px-4 py-2 text-base font-bold text-white active:bg-[#835D19] disabled:opacity-50">
              {saving ? "One moment…" : `Put them on ${rack?.name || "that rack"}, then go on with ${next.name || "the new one"}`}
            </button>
            <button type="button" disabled={saving} onClick={() => { list.moveToNext(); scan(); }} className="min-h-14 w-full rounded-xl border-2 border-[#9C6F1E] bg-white px-4 py-2 text-base font-bold disabled:opacity-50">
              Put them on {next.name || "the new rack"} instead
            </button>
          </div>
        ) : (
          summary && (
            <>
              <div className="rounded-xl bg-[#1F1D1B] p-4 text-white shadow-sm">
                <p className="text-xs uppercase tracking-widest text-gray-400">Rack</p>
                <p className="mt-0.5 text-2xl font-bold">{summary.rackLabel}</p>
                <p className="mt-1 text-xs text-gray-400">
                  Currently holds <span className="font-semibold text-white">{summary.itemCount}</span> item{summary.itemCount === 1 ? "" : "s"}.
                </p>
              </div>

              {!stranger && (
                <>
                  <SignedInBar name={summary.signedInAs ?? ""} onChangeUser={() => void changeUser()} />

                  <button type="button" onClick={scan} className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-[#6B5C32] px-4 py-3 text-lg font-bold text-white shadow-sm active:bg-[#5a4d2a]">
                    <Camera className="h-5 w-5" />
                    {n > 0 ? "Scan more items" : "Scan items"}
                  </button>
                  {noCamera && <p role="alert" className="rounded-xl border border-[#E8B2A1] bg-white p-4 text-sm text-[#9A3A2D] shadow-sm">{noCamera}</p>}
                  {said && <p role="status" className={`whitespace-pre-line rounded-xl border p-4 text-base font-semibold shadow-sm ${ON_PAGE[said.tone]}`}>{said.text}</p>}

                  <div className="space-y-3 rounded-xl border border-[#E6E0D9] bg-white p-4 shadow-sm">
                    <div className="flex items-center justify-between">
                      <p className="text-base font-bold text-[#1F1D1B]">Items to stock in</p>
                      {n > 0 && <span className="text-sm font-semibold text-[#6B5C32]">{n} item{n === 1 ? "" : "s"}</span>}
                    </div>
                    {n === 0 ? (
                      <p className="py-2 text-sm text-gray-500">
                        Nothing scanned yet. Tap <span className="font-medium">Scan items</span>, then scan box after box. Scan another rack&apos;s QR to go on with that rack.
                      </p>
                    ) : (
                      <ul className="divide-y divide-[#EFEAE5]">
                        {[...boxes].reverse().map((box) => (
                          <li key={box.key} className="flex items-center gap-2 py-2">
                            <div className="min-w-0 flex-1">
                              <p className="break-words text-sm font-medium text-[#1F1D1B]">{box.name || "Checking…"}</p>
                              {box.orderNo && <p className="text-xs text-gray-500">{box.orderNo}</p>}
                              {box.from && <p className="text-xs font-semibold text-[#9C6F1E]">Now in {box.from}, will move here</p>}
                            </div>
                            <button type="button" disabled={saving} onClick={() => list.remove(box.key)} aria-label={`Remove ${box.name || "this one"}`} className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center text-gray-400 active:text-[#9A3A2D] disabled:opacity-50">
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <button type="button" disabled={n === 0 || saving} onClick={() => void list.save()} className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-[#9C6F1E] px-4 py-3 text-lg font-bold text-white shadow-sm active:bg-[#835D19] disabled:opacity-50">
                      {saving ? <span className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" /> : <PackageCheck className="h-5 w-5" />}
                      Stock In ({n})
                    </button>
                  </div>
                </>
              )}

              {(summary.items?.length ?? 0) > 0 && (
                <div>
                  <button type="button" onClick={() => setShowContents((v) => !v)} aria-expanded={showContents} className="flex min-h-11 w-full items-center justify-between px-1 py-2">
                    <span className="text-base font-bold text-[#1F1D1B]">In this rack now</span>
                    <span className="flex items-center gap-2 text-sm text-gray-500">
                      <span className="inline-flex min-w-[24px] items-center justify-center rounded-full bg-[#E7E1D8] px-2 py-0.5 text-xs font-semibold text-[#5F5A52]">{summary.items?.length ?? 0}</span>
                      {showContents ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    </span>
                  </button>
                  {showContents && (
                    <ul className="mt-1 space-y-2">
                      {summary.items?.map((it, i) => (
                        <li key={i} className="rounded-xl border border-[#E6E0D9] bg-white px-3 py-2.5">
                          <p className="break-words text-sm font-medium text-[#1F1D1B]">{it.description}</p>
                          {(it.customerName || it.customerPO) && (
                            <p className="mt-0.5 break-words text-xs text-[#1F1D1B]">{[it.customerName, it.customerPO].filter(Boolean).join(" · ")}</p>
                          )}
                          {(it.salesOrderNo || it.stockedInDate) && (
                            <p className="mt-0.5 text-xs text-gray-500">{[it.salesOrderNo, it.stockedInDate && `stocked in ${it.stockedInDate}`].filter(Boolean).join(" · ")}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <p className="text-center text-[10px] text-gray-400">For other changes, contact the Hookka office.</p>
            </>
          )
        )}
      </main>

      <ScanOverlay camera={camera} title={`Stock in to ${rack?.name || "…"}`} said={said} onClose={camera.stop}>
        {n > 0 && (
          <button type="button" disabled={saving} onClick={() => void list.save()} className="min-h-16 w-full rounded-2xl bg-[#22c55e] px-4 py-2 text-xl font-bold text-black active:bg-[#16a34a] disabled:opacity-60">
            {saving ? "One moment…" : `Stock In (${n})`}
          </button>
        )}
      </ScanOverlay>
    </div>
  );
}
