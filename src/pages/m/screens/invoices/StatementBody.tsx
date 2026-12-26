// ---------------------------------------------------------------------------
// Invoice detail › Customer statement body (Phase 7). Lazy-loaded by
// InvoiceDetailScreen only once the section is opened, so the detail chunk does
// not carry it. Reads the customer's invoices by customer id (the whole list only
// for an invoice without one) and shows the customer's OTHER invoices, read-only (rules: customerStatementRows in invoices-mobile.ts).
// ---------------------------------------------------------------------------
import { useEffect, useState } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { M } from "../../theme";
import { money } from "../../config/helpers";
import { customerStatementRows, statusLabel } from "../../lib/invoices-mobile";
import { InfoRow, MoreButton } from "./detail-parts";

const NOTE = { padding: "8px 0 4px", fontSize: 12.5, color: M.ink } as const;

export default function StatementBody({ customerId, customerName, excludeId, onOpen, onCount }: {
  customerId: string;
  customerName: string;
  excludeId: string;
  onOpen: (invoiceId: string) => void;
  onCount: (n: number | undefined) => void;
}) {
  const stmt = useCachedJson<unknown>(customerId ? `/api/invoices?customerId=${encodeURIComponent(customerId)}` : "/api/invoices");
  const [all, setAll] = useState(false);
  const rows = customerStatementRows(stmt.data, customerName, excludeId, !!customerId);
  const count = stmt.data ? rows.length : undefined;
  // Summary count in the section header, once known.
  useEffect(() => { onCount(count); }, [count, onCount]);
  if (stmt.loading && !stmt.data) return <div style={NOTE}>Loading…</div>;
  if (stmt.error && !stmt.data) return <div style={NOTE}>Couldn’t load this customer’s invoices.</div>;
  if (rows.length === 0) return <div style={NOTE}>No other invoices for this customer.</div>;
  return (
    <>
      {(all ? rows : rows.slice(0, 8)).map((r) => (
        <InfoRow key={r.id} k={r.invoiceNo} v={`${statusLabel(r.status)} · ${money(r.balanceSen)} due`} onClick={() => onOpen(r.id)} />
      ))}
      {rows.length > 8 ? <MoreButton label={all ? "Show fewer" : `View all ${rows.length} invoices`} onClick={() => setAll((v) => !v)} /> : null}
    </>
  );
}
