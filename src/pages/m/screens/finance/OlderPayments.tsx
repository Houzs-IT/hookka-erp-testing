// ---------------------------------------------------------------------------
// Older payments on the phone (Phase 8, F8-B1): the supplier payments, other-creditor payments and old-page fund transfers
// the desktop's Payment Vouchers list merges in beside the vouchers (184 of the desktop's 385 rows on prod, May–Oct 2026).
// READ-ONLY: a list and a detail, no action menu — void, delete and bill allocation stay on the desktop. Each row says what
// it is (Supplier payment / Other creditor payment / Fund transfer) and its state (Approved = live, Cancelled = void), and
// a payment that is also a voucher is listed once, as the voucher (lib/older-payments.ts). The voucher list's own count and
// total do not include these.
// ---------------------------------------------------------------------------
import { FullPageButton } from "../../components/FullPageButton";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CloudOff, FileSearch, FileText, ListOrdered, Monitor } from "lucide-react";
import { FinBanner, FinCard, FinChips, FinDoc, FinHero, FinLabel, FinNote, FinScreen, FinSearch, FinSkel, FinState, type Row } from "./fin-kit";
import { F, dayMon, docAmt, rm } from "./fin-format";
import { useOlderPayments } from "./older-data";
import {
  OLDER_DOOR_LABEL, olderChipMatches, olderRouteId, parseOlderRouteId, type OlderChip, type OlderPayment,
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
          <FinNote mt={0}>Read-only. Recorded on their own pages and posted when saved — to void or change one, use its own page.</FinNote>
          <FullPageButton to="/accounting?tab=payments" label="Open the full vouchers page" />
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

/** One older payment, read-only: what it is, its state, what it paid. */
export function OlderPaymentDetailScreen({ id }: { id: string }) {
  const navigate = useNavigate();
  const { rows, loading, partial, refresh } = useOlderPayments(true);
  const ref = parseOlderRouteId(id);
  const p = ref ? rows.find((x) => x.door === ref.door && x.no === ref.no) ?? null : null;
  const back = () => navigate("/m/finance/vouchers?tab=older");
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
  return (
    <FinScreen title={p.no} onBack={back}>
      <FinHero k={OLDER_DOOR_LABEL[p.door]} tag={label} v={rm(p.totalSen)} s={`${p.party || "—"} · ${p.no}`} />
      <FinBanner tone="info" icon={Monitor} t="Read-only on the phone." s="Void, delete and bill allocation for this payment are on the full page." />
      <FullPageButton to="/accounting?tab=payments" label="Open the full vouchers page" />
      {!p.active ? <FinBanner tone="warn" icon={FileText} t="Cancelled." s="This payment was voided; it no longer counts in the books." /> : null}
      <FinCard title="Details" icon={FileText} rows={details} />
      <FinCard title={p.door === "SP" ? "Invoices paid" : p.door === "OCP" ? "Bills paid" : "Transfer"} icon={ListOrdered} head={{ a: "Item", b: "RM" }} rows={lineRows} />
    </FinScreen>
  );
}
