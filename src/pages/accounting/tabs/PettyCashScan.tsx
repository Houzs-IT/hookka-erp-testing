// ---------------------------------------------------------------------------
// PettyCashScan — the "Scan Petty Cash" button on New Journal Entry (owner
// 2026-12-11 「就是 petty cash 的 jv … 两个都会上传」). Drop the petty cash book
// (Excel, or a PDF / photo of it) and its receipts; the form fills with one
// debit per Out row and one credit of the whole to petty cash, each row's
// account learned from earlier petty cash journals and vouchers, each row
// marked with its receipt. Only prefills — the user reviews and saves a DRAFT.
// The logic is src/lib/petty-cash-jv.ts; the listing OCR is
// POST /api/scan-finance/petty-cash-listing; receipts go through the same
// POST /api/scan-finance/extract the payment voucher scan uses.
// ---------------------------------------------------------------------------
import { humanizeError } from "@/lib/humanize-error";
import { useRef, useState } from "react";
import { Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useEscapeClose } from "@/lib/escape-stack";
import { formatCurrency } from "@/lib/utils";
import type { LearnedLine } from "@/lib/scan-account-learn";
import {
  PETTY_CASH_ACCOUNT,
  checkListing,
  guessPettyAccount,
  jvDateFor,
  jvDescriptionFor,
  lineDescription,
  listingFromAoa,
  matchReceipts,
  type ListingCheck,
  type PettyListing,
  type PettyReceipt,
  type PettyRow,
  type RowReceiptStatus,
} from "@/lib/petty-cash-jv";

export type PettyScanLine = {
  accountCode: string;
  debitSen: number;
  creditSen: number;
  description: string;
  /** Where the account came from, shown under the picker. */
  hint?: { kind: "learned" | "suggested"; text: string };
  /** The row's receipt (debit lines only). */
  receipt?: RowReceiptStatus;
  /** The listing row (1-based, header excluded) — for the balance warnings. */
  row?: number;
};
export type PettyScanResult = {
  date: string | null;
  description: string;
  lines: PettyScanLine[];
  check: ListingCheck;
  openingSen: number | null;
  inRows: number;
  extraReceipts: { label: string; totalSen: number }[];
  failedReceipts: string[];
  receiptCount: number;
  /** Files to keep as the journal's attachments once it is saved (PDF / photos — the file store takes no Excel). */
  attach: File[];
  listingIsExcel: boolean;
};

const isExcel = (f: File) => /\.(xlsx|xls|csv)$/i.test(f.name);

async function readJson<T>(url: string): Promise<T[]> {
  try {
    const r = await fetch(url, { cache: "no-store" });
    const j = (await r.json()) as { success?: boolean; data?: T[] } | T[];
    return Array.isArray(j) ? j : j?.success ? j.data ?? [] : [];
  } catch {
    return [];
  }
}

type JvForHistory = { entryNo?: string; date?: string; status?: string; lifecycleState?: string | null; lines?: { accountCode: string; debitSen: number; creditSen: number; description?: string }[] };
type PvForHistory = { payee?: string | null; description?: string | null; date?: string; status?: string; approvalState?: string | null; approval_state?: string | null; pvKind?: string | null; lines?: { accountCode: string; description?: string | null }[] };

/** What the account guess learns from: debit lines of posted journals that credit petty cash, and approved voucher lines. */
async function loadHistory(): Promise<{ jv: LearnedLine[]; pv: LearnedLine[] }> {
  const [jvs, pvs] = await Promise.all([readJson<JvForHistory>("/api/accounting/journals"), readJson<PvForHistory>("/api/accounting/payment-vouchers?paged=1")]);
  const jv: LearnedLine[] = [];
  for (const e of jvs) {
    if (e.status !== "POSTED" || (e.lifecycleState ?? "ACTIVE") !== "ACTIVE") continue;
    const lines = e.lines ?? [];
    if (!lines.some((l) => l.accountCode === PETTY_CASH_ACCOUNT && l.creditSen > 0)) continue;
    for (const l of lines) {
      if (l.debitSen > 0 && l.accountCode !== PETTY_CASH_ACCOUNT && l.description) {
        jv.push({ payee: e.entryNo ?? "", description: l.description, accountCode: l.accountCode, date: String(e.date ?? "") });
      }
    }
  }
  const pv: LearnedLine[] = [];
  for (const r of pvs) {
    const approved = r.status === "POSTED" && ((r.approvalState ?? r.approval_state) ?? "APPROVED") === "APPROVED";
    if (!approved || r.pvKind === "AP" || r.pvKind === "TRANSFER") continue;
    for (const l of r.lines ?? []) pv.push({ payee: r.payee ?? "", description: l.description || r.description || "", accountCode: l.accountCode, date: String(r.date ?? "") });
  }
  return { jv, pv };
}

async function readListing(file: File): Promise<PettyListing> {
  if (isExcel(file)) {
    const XLSX = await import("xlsx");
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: "" });
    const l = listingFromAoa(aoa);
    if ("error" in l) throw new Error(l.error);
    return l;
  }
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/scan-finance/petty-cash-listing", { method: "POST", body: fd });
  const j = (await res.json().catch(() => null)) as { success?: boolean; error?: string; data?: PettyListing } | null;
  if (!j?.success || !j.data) throw new Error(j?.error || "Could not read the listing");
  return j.data;
}

type ReceiptDoc = { partyName: string | null; docNo: string | null; docDate: string | null; totalSen: number | null; lines: { amountSen: number }[] };

/** Every receipt in every file, read three files at a time. */
async function readReceipts(files: File[], onProgress: (done: number) => void): Promise<{ receipts: (PettyReceipt & { label: string })[]; failed: string[] }> {
  const receipts: (PettyReceipt & { label: string })[] = [];
  const failed: string[] = [];
  let next = 0;
  let done = 0;
  const one = async (fi: number) => {
    const f = files[fi];
    try {
      const fd = new FormData();
      fd.append("file", f);
      const res = await fetch("/api/scan-finance/extract", { method: "POST", body: fd });
      const j = (await res.json().catch(() => null)) as { success?: boolean; data?: ReceiptDoc & { docs?: ReceiptDoc[] } } | null;
      if (!j?.success || !j.data) { failed.push(f.name); return; }
      const docs = j.data.docs?.length ? j.data.docs : [j.data];
      docs.forEach((d, di) => {
        const total = d.totalSen ?? d.lines.reduce((s, l) => s + l.amountSen, 0);
        if (total > 0) {
          receipts.push({
            key: `${fi}:${di}`,
            payee: d.partyName ?? "",
            date: d.docDate,
            totalSen: total,
            label: [d.partyName, d.docNo, docs.length > 1 ? `${f.name} #${di + 1}` : f.name].filter(Boolean).join(" · "),
          });
        }
      });
    } catch {
      failed.push(f.name);
    } finally {
      onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, files.length) }, async () => {
    while (next < files.length) await one(next++);
  }));
  return { receipts, failed };
}

function buildPettyScan(listing: PettyListing, history: { jv: LearnedLine[]; pv: LearnedLine[] }, receipts: (PettyReceipt & { label: string })[]): Omit<PettyScanResult, "failedReceipts" | "attach" | "listingIsExcel"> {
  const outRows = listing.rows.map((r, i) => ({ r, row: i + 1 })).filter((x) => x.r.outSen > 0);
  const match = matchReceipts(outRows.map((x) => x.r), receipts);
  const lines: PettyScanLine[] = outRows.map(({ r, row }, i) => {
    const g = guessPettyAccount(history.jv, history.pv, r);
    const hint: PettyScanLine["hint"] = !g
      ? undefined
      : g.source === "suggested"
        ? { kind: "suggested", text: `Suggested — like ${g.basis}` }
        : g.source === "payee-usual"
          ? { kind: "learned", text: `Learned — this payee's usual account (${g.basis})` }
          : { kind: "learned", text: `Learned — like "${g.basis}"` };
    return { accountCode: g?.accountCode ?? "", debitSen: r.outSen, creditSen: 0, description: lineDescription(r), hint, receipt: receipts.length ? match.rows[i] : undefined, row };
  });
  const totalOut = outRows.reduce((s, x) => s + x.r.outSen, 0);
  const date = jvDateFor(listing.rows as PettyRow[]);
  lines.push({ accountCode: PETTY_CASH_ACCOUNT, debitSen: 0, creditSen: totalOut, description: date ? jvDescriptionFor(date) : "Petty Cash Reimburse" });
  const byKey = new Map(receipts.map((x) => [x.key, x]));
  return {
    date,
    description: date ? jvDescriptionFor(date) : "Petty Cash Reimburse",
    lines,
    check: checkListing(listing),
    openingSen: listing.openingSen,
    inRows: listing.rows.filter((r) => r.inSen > 0).length,
    extraReceipts: match.extra.map((k) => ({ label: byKey.get(k)?.label ?? k, totalSen: byKey.get(k)?.totalSen ?? 0 })),
    receiptCount: receipts.length,
  };
}

export function PettyCashScanButton({ onResult }: { onResult: (r: PettyScanResult) => void }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<File | null>(null);
  const [receipts, setReceipts] = useState<File[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const listingRef = useRef<HTMLInputElement | null>(null);
  const receiptRef = useRef<HTMLInputElement | null>(null);
  useEscapeClose(() => { if (!busy) setOpen(false); }, open);

  const run = async () => {
    if (!listing) return;
    try {
      setBusy(isExcel(listing) ? "Reading the listing…" : "Reading the listing… (~30–90s)");
      const [l, history] = await Promise.all([readListing(listing), loadHistory()]);
      let read: Awaited<ReturnType<typeof readReceipts>> = { receipts: [], failed: [] };
      if (receipts.length) {
        setBusy(`Reading receipts… 0 / ${receipts.length}`);
        read = await readReceipts(receipts, (n) => setBusy(`Reading receipts… ${n} / ${receipts.length}`));
      }
      const built = buildPettyScan(l, history, read.receipts);
      if (built.lines.length < 2) throw new Error("The listing has no Out rows.");
      onResult({
        ...built,
        failedReceipts: read.failed,
        attach: [...(isExcel(listing) ? [] : [listing]), ...receipts],
        listingIsExcel: isExcel(listing),
      });
      setOpen(false);
      setListing(null);
      setReceipts([]);
    } catch (e) {
      toast.error(humanizeError(e, "Scan failed"));
    } finally {
      setBusy(null);
    }
  };

  const zone = "rounded-lg border-2 border-dashed px-4 py-6 text-center cursor-pointer transition-colors border-[#E2DDD8] hover:bg-[#FAF8F6]";
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} title="Scan the petty cash listing and its receipts — the journal fills for your review">
        <Upload className="h-4 w-4 mr-1.5" /> Scan Petty Cash
      </Button>
      {open && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => { if (!busy) setOpen(false); }}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-5 border-b border-[#E2DDD8]">
              <div>
                <h2 className="text-base font-semibold text-[#1F1D1B]">Scan Petty Cash</h2>
                <p className="text-xs text-[#6B7280] mt-0.5">One debit per Out row, credited to {PETTY_CASH_ACCOUNT} petty cash. Fills the form for your review — nothing is saved or posted.</p>
              </div>
              <button onClick={() => { if (!busy) setOpen(false); }} className="text-[#9CA3AF] hover:text-[#6B7280] text-lg leading-none">✕</button>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <p className="text-xs font-medium text-[#6B7280] mb-1">1. Petty cash listing (required)</p>
                <div
                  className={zone}
                  onClick={() => { if (!busy) listingRef.current?.click(); }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); if (!busy && e.dataTransfer.files[0]) setListing(e.dataTransfer.files[0]); }}
                >
                  {listing ? (
                    <span className="text-sm text-[#1F1D1B]">{listing.name}</span>
                  ) : (
                    <span className="text-sm text-[#6B7280]">Drop the listing — Excel (most exact), or a PDF / photo of it</span>
                  )}
                </div>
                <input ref={listingRef} type="file" accept=".xlsx,.xls,.csv,.pdf,image/*" className="sr-only" onChange={(e) => { if (e.target.files?.[0]) setListing(e.target.files[0]); e.target.value = ""; }} />
              </div>
              <div>
                <p className="text-xs font-medium text-[#6B7280] mb-1">2. Receipts (optional — checked against the rows and kept with the journal)</p>
                <div
                  className={zone}
                  onClick={() => { if (!busy) receiptRef.current?.click(); }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); if (!busy) setReceipts((r) => [...r, ...Array.from(e.dataTransfer.files)]); }}
                >
                  <span className="text-sm text-[#6B7280]">{receipts.length ? `${receipts.length} file${receipts.length === 1 ? "" : "s"} — drop more or click to add` : "Drop receipt photos or PDFs (several receipts in one PDF are fine)"}</span>
                </div>
                <input ref={receiptRef} type="file" multiple accept=".pdf,image/*" className="sr-only" onChange={(e) => { const fs = Array.from(e.target.files ?? []); setReceipts((r) => [...r, ...fs]); e.target.value = ""; }} />
                {receipts.length > 0 && (
                  <ul className="mt-2 max-h-28 overflow-y-auto text-xs text-[#6B7280] divide-y divide-[#F0ECE9]">
                    {receipts.map((f, i) => (
                      <li key={`${f.name}-${i}`} className="flex items-center justify-between py-0.5">
                        <span className="truncate">{f.name}</span>
                        {!busy && <button className="text-[#9A3A2D] p-0.5" title="Remove" onClick={() => setReceipts((r) => r.filter((_, j) => j !== i))}><X className="h-3 w-3" /></button>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[#6B7280]">{busy ?? (receipts.length ? `About ${Math.max(1, Math.ceil(receipts.length / 3) * 30 / 60)} min for ${receipts.length} receipts — keep this open` : "")}</span>
                <Button variant="primary" size="sm" disabled={!listing || !!busy} onClick={() => void run()}>
                  {busy ? "Scanning…" : "Scan & fill"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** The summary above the lines after a scan: balance check, receipts, what was left out. */
export function PettyScanSummary({ r }: { r: PettyScanResult }) {
  const c = r.check;
  const closingOff = c.expectedClosingSen != null && c.listedClosingSen != null && Math.abs(c.expectedClosingSen - c.listedClosingSen) > 1;
  const counts = { ok: 0, amount: 0, none: 0 };
  for (const l of r.lines) if (l.receipt) counts[l.receipt.status] += 1;
  const warn = "text-[#9A3A2D]";
  return (
    <div className="rounded-md border border-[#E2DDD8] bg-[#FAF8F5] px-4 py-3 text-xs text-[#4B5563] space-y-1">
      <div className="font-medium text-[#1F1D1B]">Scanned petty cash — review every line before saving</div>
      <div>
        {r.lines.length - 1} Out rows, total {formatCurrency(c.totalOutSen)} → credited to {PETTY_CASH_ACCOUNT}.
        {r.inRows > 0 && ` ${r.inRows} In row${r.inRows === 1 ? "" : "s"} (top-up, ${formatCurrency(c.totalInSen)}) left out — a top-up is its own payment voucher.`}
      </div>
      {c.expectedClosingSen != null && c.listedClosingSen != null && (
        <div className={closingOff ? warn : ""}>
          Opening {formatCurrency(r.openingSen ?? 0)} − Out + In = {formatCurrency(c.expectedClosingSen)}; the listing's last balance is {formatCurrency(c.listedClosingSen)}
          {closingOff ? " — they differ, check the rows below." : " ✓"}
        </div>
      )}
      {c.breaks.length > 0 && (
        <div className={warn}>The Balance does not follow on listing row{c.breaks.length === 1 ? "" : "s"} {c.breaks.map((b) => b + 1).join(", ")} — a misread amount or a typo on the sheet.</div>
      )}
      {r.receiptCount > 0 && (
        <div>
          Receipts: {counts.ok} matched ✓{counts.amount > 0 && <span className={warn}> · {counts.amount} amount differs</span>}
          {counts.none > 0 && <span> · {counts.none} rows with no receipt</span>}
        </div>
      )}
      {r.extraReceipts.length > 0 && (
        <div className={warn}>
          Receipts not on the listing: {r.extraReceipts.map((x) => `${x.label} (${formatCurrency(x.totalSen)})`).join("; ")}
        </div>
      )}
      {r.failedReceipts.length > 0 && <div className={warn}>Could not read: {r.failedReceipts.join(", ")}</div>}
      {r.attach.length > 0 && <div>{r.attach.length} file{r.attach.length === 1 ? "" : "s"} will be attached to the journal when you save.</div>}
      {r.listingIsExcel && <div>The Excel listing itself is not attached (attachments take PDF / photos) — attach a PDF of it if you want it on file.</div>}
    </div>
  );
}

/** The receipt mark beside a scanned debit line. */
export function ReceiptMark({ s }: { s: RowReceiptStatus }) {
  if (s.status === "ok") return <span className="text-[10px] text-[#4F7C3A]" title="A receipt of this amount">✓ receipt</span>;
  if (s.status === "amount") return <span className="text-[10px] text-[#9A3A2D]" title="A receipt from this payee, but the amount differs">⚠ receipt {formatCurrency(s.receiptSen)}</span>;
  return <span className="text-[10px] text-[#9CA3AF]">no receipt</span>;
}
