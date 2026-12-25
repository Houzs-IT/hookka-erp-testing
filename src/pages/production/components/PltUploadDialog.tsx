// HK-0036 — attach a bedframe cut file (.plt) to the Fab Cut cards it covers.
// Optional [YH, 2026-11-30]. The cards are the ones Sent at the same time in
// the same colour (one nesting job); the list shows before saving and cards
// can be unticked. Sofa layouts are not uploaded here: they live in the CNC
// template library. Metres = the "NNMTR" in the file name, editable.
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { parseMetresFromName } from "@/api/lib/cnc-cut-list";
import type { DeptRow } from "../types";
import { humanizeError } from "@/lib/humanize-error";

type Marker = { id: string; fileName: string; metres: number | null; jobCardIds: string[] };

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

async function api(url: string, init?: RequestInit): Promise<void> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
  if (!res.ok || body.success === false) throw new Error(body.error || `Request failed — ${humanizeError({ status: res.status })}`);
}

export function PltUploadButton(props: { rows: DeptRow[]; markers: Marker[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} title="Attach a bedframe cut file (.plt) to the cards it cuts">
        Attach cut file (.plt)
      </Button>
      {open && <PltUploadDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function PltUploadDialog({
  rows,
  markers,
  onChanged,
  onClose,
}: {
  rows: DeptRow[];
  markers: Marker[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const { toast } = useToast();
  // Nesting jobs = Sent time + colour, among Sent non-sofa cards; newest first.
  const jobs = useMemo(() => {
    const m = new Map<string, { sentAt: string; colour: string; cards: DeptRow[] }>();
    for (const r of rows) {
      if (!r.distributedAt || (r.category || "").toUpperCase() === "SOFA") continue;
      const k = `${r.distributedAt}|${r.colour}`;
      if (!m.has(k)) m.set(k, { sentAt: r.distributedAt, colour: r.colour, cards: [] });
      m.get(k)!.cards.push(r);
    }
    return [...m.entries()].sort((a, b) => b[1].sentAt.localeCompare(a[1].sentAt) || a[1].colour.localeCompare(b[1].colour));
  }, [rows]);
  const [jobKey, setJobKey] = useState(jobs[0]?.[0] ?? "");
  const job = jobs.find(([k]) => k === jobKey)?.[1];
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<File | null>(null);
  const [metres, setMetres] = useState("");
  const [busy, setBusy] = useState(false);

  const ids = new Set(job?.cards.map((c) => c.jobCardId) ?? []);
  const attached = markers.filter((m) => m.jobCardIds.some((id) => ids.has(id)));
  const ticked = job?.cards.filter((c) => !unticked.has(c.jobCardId)) ?? [];

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      if (!job || !file) return;
      const fd = new FormData();
      fd.append("file", file);
      fd.append("jobCardIds", JSON.stringify(ticked.map((c) => c.jobCardId)));
      fd.append("sentAt", job.sentAt);
      fd.append("colour", job.colour);
      fd.append("metres", metres.trim());
      await api("/api/cnc-cut-list/markers", { method: "POST", body: fd });
      toast.success(`Attached ${file.name} to ${ticked.length} card(s)`);
      setFile(null);
      setMetres("");
    });
  const remove = (id: string) => run(() => api(`/api/cnc-cut-list/markers/${encodeURIComponent(id)}`, { method: "DELETE" }));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3" onClick={onClose}>
      <div
        className="max-h-[90vh] w-[640px] max-w-full overflow-y-auto rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 flex items-center">
          <h3 className="text-[14px] font-semibold text-[#3A2E22]">Attach cut file (.plt)</h3>
          <button type="button" className="ml-auto text-[12px] text-[#6B5E50] hover:underline" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="mb-3 text-[12px] text-[#6B5E50]">
          Optional. Pick the cards Sent together in one colour, then the .plt made for them. Sofa layouts go in the CNC
          template library. ERP does not send anything to the cutter.
        </p>
        {jobs.length === 0 ? (
          <div className="text-[12px] text-[#9A918A]">No Sent bedframe cards in the current filter. Print Schedule with "Mark all" first.</div>
        ) : (
          <>
            <label className="mb-2 block text-[12px] text-[#3A2E22]">
              Sent + colour{" "}
              <select
                value={jobKey}
                onChange={(e) => {
                  setJobKey(e.target.value);
                  setUnticked(new Set());
                }}
                className="ml-1 rounded border border-[#E6E0D9] px-2 py-1 text-[12px]"
              >
                {jobs.map(([k, j]) => (
                  <option key={k} value={k}>
                    {when(j.sentAt)} · {j.colour || "(no colour)"} ({j.cards.length})
                  </option>
                ))}
              </select>
            </label>
            <div className="mb-2 max-h-48 overflow-y-auto rounded border border-[#F0ECE7] p-2 text-[12px]">
              {job?.cards.map((c) => (
                <label key={c.jobCardId} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!unticked.has(c.jobCardId)}
                    onChange={(e) =>
                      setUnticked((s) => {
                        const n = new Set(s);
                        if (e.target.checked) n.delete(c.jobCardId);
                        else n.add(c.jobCardId);
                        return n;
                      })
                    }
                  />
                  <span>
                    {c.soId} · {c.model} · {c.wip} · {c.size}
                    {c.dueDate ? ` · due ${c.dueDate.slice(0, 10)}` : ""}
                  </span>
                </label>
              ))}
            </div>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px]">
              <input
                type="file"
                accept=".plt"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setFile(f);
                  setMetres(f ? String(parseMetresFromName(f.name) ?? "") : "");
                }}
              />
              <input
                aria-label="Metres"
                value={metres}
                onChange={(e) => setMetres(e.target.value)}
                placeholder="metres"
                inputMode="decimal"
                className="w-20 rounded border border-[#E2DDD8] px-1 py-0.5 text-right"
              />
              <span className="text-[#6B5E50]">m</span>
              <Button size="sm" className="ml-auto" onClick={save} disabled={busy || !file || ticked.length === 0}>
                {busy ? "Saving…" : `Attach to ${ticked.length} card(s)`}
              </Button>
            </div>
            {attached.length > 0 && (
              <div className="border-t border-[#F0ECE7] pt-2 text-[12px]">
                <div className="mb-1 font-semibold text-[#3A2E22]">Already attached</div>
                {attached.map((m) => (
                  <div key={m.id} className="flex items-center gap-2">
                    <a className="text-[#3E6570] hover:underline" href={`/api/cnc-cut-list/markers/${m.id}/file`}>
                      {m.fileName}
                    </a>
                    <span className="text-[#6B5E50]">
                      {m.metres != null ? `${m.metres} m · ` : ""}
                      {m.jobCardIds.length} card(s)
                    </span>
                    <button type="button" className="ml-auto text-[#B4453A] hover:underline" onClick={() => remove(m.id)} disabled={busy}>
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
