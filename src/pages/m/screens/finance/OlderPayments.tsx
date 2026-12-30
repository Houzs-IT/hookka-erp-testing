// ---------------------------------------------------------------------------
// Older payments on the phone (Phase 8, F8-B1): the supplier payments, other-creditor payments and old-page fund transfers
// the desktop's Payment Vouchers list merges in beside the vouchers (184 of the desktop's 385 rows on prod, May–Oct 2026).
// A list and a detail; the detail voids, deletes and restores through the document's own address, and edits the text of a
// fund transfer. The bills a payment covers, and printing, are on its own page. Each row says what
// it is (Supplier payment / Other creditor payment / Fund transfer) and its state (Approved = live, Cancelled = void), and
// a payment that is also a voucher is listed once, as the voucher (lib/older-payments.ts). The voucher list's own count and
// total do not include these.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Ban, CloudOff, Ellipsis, FileSearch, FileText, ListOrdered, Pencil, Printer, RotateCcw, Trash2, type LucideIcon } from "lucide-react";
import { invalidateCachePrefix } from "@/lib/cached-fetch";
import { fundTransferReference } from "@/lib/pv-transfer";
import { usePermissions } from "@/lib/use-permission";
import { mutateJson } from "../../config/mutate";
import { FULL_PAGE_STATE } from "../../lib/phone-screens";
import { FinBanner, FinCard, FinChips, FinDoc, FinHero, FinLabel, FinNote, FinScreen, FinSearch, FinSheet, FinSkel, FinState, type Row, type SheetRow } from "./fin-kit";
import { useFinDialog } from "./fin-dialog";
import { FinPage, PageText } from "./fin-overlay";
import { useFinToast } from "./fin-toast";
import { F, dayMon, docAmt, rm } from "./fin-format";
import { useOlderPayments } from "./older-data";
import {
  OLDER_DOOR_LABEL, OLDER_PAGE, olderActionUrl, olderActions, olderChipMatches, olderPerm, olderRouteId, parseOlderRouteId,
  type OlderAction, type OlderChip, type OlderPayment,
} from "../../lib/older-payments";

const ST: Record<"on" | "off", [string, string, string]> = { on: ["Approved", "#4F7C3A", "#EEF3E4"], off: ["Cancelled", "#9A3A2D", "#F9E1DA"] };
const chipFor = (p: OlderPayment) => ST[p.active ? "on" : "off"];

/** The "Older payments" half of the Payment Vouchers list. */
export function OlderPaymentsPane() {
  const navigate = useNavigate();
  const { rows: all, loading, partial, spBlocked, refresh } = useOlderPayments(true);
  const [chip, setChip] = useState<OlderChip>("ALL");
  const [q, setQ] = useState("");
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return all
      .filter((p) => olderChipMatches(p, chip))
      .filter((p) => !t || [p.no, p.party, p.reference, p.note].some((x) => x.toLowerCase().includes(t)));
  }, [all, chip, q]);
  const count = (c: OlderChip) => all.filter((p) => olderChipMatches(p, c)).length;
  const advance = count("ADVANCE_OPEN");
  const liveSen = rows.filter((p) => p.active).reduce((t, p) => t + p.totalSen, 0);
  return (
    <>
      {partial ? <FinBanner tone="warn" icon={CloudOff} t="Some payments could not be loaded." s="The list may be missing documents — reopen the screen to try again." /> : null}
      {spBlocked ? <FinNote>Supplier payments need Invoices access, so they are left out of this list.</FinNote> : null}
      {loading ? (
        <FinSkel n={3} h={108} />
      ) : (
        <>
          <FinSearch v={q} on={setQ} ph="Payment no., payee or reference" />
          <FinChips
            opts={([["ALL", "All"], ["APPROVED", "Approved"], ...(advance ? [["ADVANCE_OPEN", "Advance open"]] : []), ["CANCELLED", "Cancelled"]] as [OlderChip, string][]).map(([k, l]) => ({ k, l, n: count(k) }))}
            cur={chip}
            set={setChip}
          />
          <FinLabel l={`${rows.length} ${rows.length === 1 ? "PAYMENT" : "PAYMENTS"}`} r={`${rm(liveSen)} live`} />
          <FinNote mt={0}>Posted when they were saved. Open one to void, delete or restore it.</FinNote>
          {rows.length === 0 ? (
            <FinState icon={FileSearch} bg={F.cream} c={F.gold} t="No payments" s={q.trim() ? "Nothing matches your search." : "Nothing in this status."} btn={partial ? { l: "Try again", onTap: refresh } : undefined} />
          ) : (
            rows.map((p) => {
              const [label, fg, bg] = chipFor(p);
              return (
                <FinDoc
                  key={p.key}
                  test="older-payment-card"
                  code={p.no}
                  st={label}
                  stFg={fg}
                  stBg={bg}
                  rail={fg}
                  date={dayMon(p.date)}
                  party={p.party || "—"}
                  op={p.active ? 1 : 0.65}
                  aria={`${OLDER_DOOR_LABEL[p.door]} ${p.no}, ${label}`}
                  refs={[
                    { k: "Type", v: OLDER_DOOR_LABEL[p.door] },
                    ...(p.reference ? [{ k: "Ref", v: p.reference }] : []),
                    ...(p.advanceOpen ? [{ k: "Advance", v: "Open" }] : []),
                  ]}
                  amts={[docAmt("Total", rm(p.totalSen), { gold: true }), docAmt("Paid from", p.via || "—", { fs: 12.5 })]}
                  onTap={() => navigate(`/m/finance/vouchers/${encodeURIComponent(olderRouteId(p))}`)}
                />
              );
            })
          )}
        </>
      )}
    </>
  );
}

const ACT: Record<OlderAction, { l: string; done: string; icon: LucideIcon; body: string }> = {
  void: { l: "Void", done: "voided", icon: Ban, body: "A reversal entry will be posted (nothing is deleted)." },
  delete: { l: "Delete", done: "deleted", icon: Trash2, body: "It will be hidden from the ledger (still visible in the audit log)." },
  unvoid: { l: "Restore", done: "restored", icon: RotateCcw, body: "It counts in the books again." },
};

/** One older payment: what it is, its state, what it paid, and its actions. */
export function OlderPaymentDetailScreen({ id }: { id: string }) {
  const navigate = useNavigate();
  const { rows, loading, partial, refresh } = useOlderPayments(true);
  const ref = parseOlderRouteId(id);
  const p = ref ? rows.find((x) => x.door === ref.door && x.no === ref.no) ?? null : null;
  const back = () => navigate("/m/finance/vouchers?tab=older");
  const { hasPermission } = usePermissions();
  const toast = useFinToast();
  const dialog = useFinDialog();
  const [moreOpen, setMoreOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const reread = () => {
    invalidateCachePrefix("/api/supplier-payments");
    invalidateCachePrefix("/api/accounting");
    refresh();
  };
  if (!p) {
    return (
      <FinScreen title="Payment" onBack={back}>
        {loading ? (
          <FinSkel n={3} h={108} />
        ) : partial ? (
          <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the payment" s="Could not load it. The finance service didn't answer." btn={{ l: "Try again", onTap: refresh }} />
        ) : (
          <FinState icon={FileSearch} bg={F.cream} c={F.gold} t="Payment not found" s="This payment was not found (it may have been deleted, or it is a voucher — open it from the Vouchers list)." />
        )}
      </FinScreen>
    );
  }
  const [label] = chipFor(p);
  const kv = (l: string, v: string, i: number): Row => ({ key: l, l, w: 500, lc: F.muted, fs: 12.5, v: v || "—", vfs: 12.5, vw: 600, bt: i ? undefined : "none" });
  const details: Row[] = [
    ["Type", OLDER_DOOR_LABEL[p.door]],
    ["Date", p.date],
    [p.door === "FT" ? "From account" : "Paid from", p.via],
    ["Reference", p.reference],
    [p.door === "FT" ? "Description" : "Covers", p.note],
  ].map(([l, v], i) => kv(l, v, i));
  const lineRows: Row[] = [
    ...p.lines.map((l, i) => ({ key: `l${i}`, l: l.label, s: l.sub, v: rm(l.sen) })),
    { key: "total", l: "Total", w: 800, v: rm(p.totalSen), vw: 800, bg: F.cream },
  ];
  const act = async (a: OlderAction) => {
    setMoreOpen(false);
    const ok = await dialog.ask({ title: `${ACT[a].l} ${OLDER_DOOR_LABEL[p.door].toLowerCase()}?`, body: `${p.no} · ${rm(p.totalSen)}. ${ACT[a].body}`, icon: ACT[a].icon, okL: ACT[a].l, danger: a !== "unvoid" });
    if (ok === null) return;
    setBusy(true);
    const res = await mutateJson(olderActionUrl(p), "POST", { action: a });
    setBusy(false);
    if (!res.ok) return toast.show(res.error ?? "Failed");
    reread();
    toast.show(`${p.no} ${ACT[a].done}`);
  };
  const saveText = async () => {
    if (busy) return;
    setBusy(true);
    const res = await mutateJson(`/api/accounting/fund-transfers/${encodeURIComponent(p.no)}/description`, "PUT", { reference: text });
    setBusy(false);
    if (!res.ok) return setErr(res.error ?? "Failed");
    setText(null);
    reread();
    toast.show("Description saved");
  };
  const may = hasPermission(...olderPerm(p.door));
  const menu: SheetRow[] = [
    ...(may && p.door === "FT" && p.active ? [{ key: "text", l: "Edit description", icon: Pencil, w: 700, onTap: () => { setMoreOpen(false); setErr(""); setText(fundTransferReference(p.no, p.note)); } }] : []),
    ...(may ? olderActions(p.state).map((a) => ({ key: a, l: ACT[a].l, icon: ACT[a].icon, w: 700, ...(a === "unvoid" ? {} : { icBg: "#FBE7E3", icC: F.neg, lc: F.neg }), onTap: () => void act(a) })) : []),
    { key: "page", l: p.door === "FT" ? "Print" : "Print or change the bills", s: "Opens the full page", icon: Printer, w: 700, onTap: () => navigate(OLDER_PAGE[p.door], { state: FULL_PAGE_STATE }) },
  ];
  return (
    <FinScreen title={p.no} onBack={back} actions={[{ icon: Ellipsis, aria: "More actions", disabled: busy, onTap: () => setMoreOpen(true) }]}>
      <FinSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="Payment actions" sub={p.no} rows={menu} />
      <FinPage open={text !== null} title="Edit description" onCancel={() => setText(null)} err={err} foot={{ l: busy ? "Saving…" : "Save", onTap: () => void saveText(), disabled: busy }}>
        <PageText l="Description" v={text ?? ""} on={setText} maxLength={200} />
      </FinPage>
      {dialog.node}
      {toast.node}
      <FinHero k={OLDER_DOOR_LABEL[p.door]} tag={label} v={rm(p.totalSen)} s={`${p.party || "—"} · ${p.no}`} />
      {!p.active ? <FinBanner tone="warn" icon={FileText} t="Cancelled." s="This payment was voided; it no longer counts in the books." /> : null}
      <FinCard title="Details" icon={FileText} rows={details} />
      <FinCard title={p.door === "SP" ? "Invoices paid" : p.door === "OCP" ? "Bills paid" : "Transfer"} icon={ListOrdered} head={{ a: "Item", b: "RM" }} rows={lineRows} />
    </FinScreen>
  );
}
