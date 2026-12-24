// Finished stock, one row per exact build instead of one per product. The same
// rows the Stock Take counts, so the two always tally.
import { LoadFailed } from "@/components/load-failed";
import { useMemo } from "react";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { useCachedJson } from "@/lib/cached-fetch";
import type { FgVariant } from "@/lib/fg-stock";
import { fgVariantColumns } from "./fg-variant-columns";

export type FgShelfRow = FgVariant & { id: string; code: string; forOrdersQty: number; deadStockQty: number; systemQty: number; orders: string[] };

const columns: Column<FgShelfRow>[] = [
  { key: "code", label: "Code", width: "150px", sortable: true, render: (_v, r) => <span className="doc-number font-medium">{r.code}</span> },
  { key: "productName", label: "Name", width: "210px", sortable: true },
  { key: "category", label: "Category", width: "100px", sortable: true },
  ...fgVariantColumns<FgShelfRow>(),
  { key: "forOrdersQty", label: "Made for orders", width: "120px", align: "right", sortable: true, total: "sum" },
  { key: "deadStockQty", label: "Dead stock", width: "100px", align: "right", sortable: true, total: "sum" },
  { key: "systemQty", label: "Qty", width: "70px", align: "right", sortable: true, total: "sum" },
  { key: "orders", label: "Orders", width: "220px", render: (_v, r) => <span className="text-xs text-[#6B7280]" title={r.orders.join(", ")}>{r.orders.join(", ") || "—"}</span> },
];

export function FgByVariant({ category, search }: { category: string; search: string }) {
  const { data, loading, failure, refresh } = useCachedJson<{ data?: FgShelfRow[]; error?: string }>("/api/stock-count/shelf?kind=FG", 30);
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.data ?? []).filter((r) =>
      (!category || category === "ALL" || r.category === category) &&
      (!q || [r.code, r.productName, r.fabricCode, r.specialOrder, ...r.orders].some((v) => v.toLowerCase().includes(q))));
  }, [data, category, search]);
  if (loading && !data) return <p className="text-xs text-[#6B7280]">Loading…</p>;
  if (!data && failure) return <LoadFailed onRetry={refresh} />;
  if (data?.error) return <p className="text-xs text-[#9A3A2D]">{data.error}</p>;
  return <DataGrid columns={columns} data={rows} keyField="id" gridId="inventory-fg-variant" virtualize />;
}
