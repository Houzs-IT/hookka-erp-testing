// Purchases by goods received: the invoices counted in another month than their own (both P&L views show it).
import { FileSpreadsheet } from "lucide-react";
import { FinCard } from "./fin-kit";
import { rm } from "./fin-format";
import type { ReceiptShift } from "./pl-data";

export function ReceiptShiftsCard({ shifts }: { shifts: ReceiptShift[] }) {
  return (
    <FinCard
      title="Purchases by goods received"
      icon={FileSpreadsheet}
      sub={shifts.length === 0 ? "No invoice in this period has a received date in another month, so the figures are the same as by invoice date." : `${shifts.length} invoice${shifts.length === 1 ? "" : "s"} counted in the month the goods arrived, not the invoice month.`}
      rows={shifts.length ? shifts.map((x) => ({ key: x.piNo, l: `${x.piNo} · ${x.supplierName}`, s: `Invoice ${x.invoiceDate} · received ${x.receivedDate}`, v: rm(x.amountSen) })) : undefined}
      test="pl-receipt-shifts"
    />
  );
}
