// ---------------------------------------------------------------------------
// Delivery Returns — list page. Mirrors the Delivery Order module (DataGrid +
// status badges + summary cards + search) so it looks native to the app.
// Reads /api/delivery-returns. Rows open the detail page.
// ---------------------------------------------------------------------------
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { useCachedJson, invalidateCachePrefix } from "@/lib/cached-fetch";
import { useIdempotencyKey } from "@/lib/idempotency-key";
import { useToast } from "@/components/ui/toast";
import { Undo2, Plus, X, Loader2 } from "lucide-react";
import { deliveryReturnBucket, deliveryReturnStatus } from "@/lib/delivery-return-status";
import { useOlderList } from "@/lib/use-older-list";
import { ShowOlder } from "@/components/ui/show-older";
import { useDiscardGuard } from "@/lib/use-discard-guard";
import { useNavGuard } from "@/lib/use-nav-guard";
import { figureOrDash } from "@/lib/loading-figure";

interface ReturnItem {
  problem: string;
  productCode: string;
  /** Per-line ref — the header carries only ONE customer PO, but a DO can span
   *  several SOs, so the list shows the first line's Reference. */
  reference: string;
}
interface DeliveryReturn {
  id: string;
  returnNo: string;
  doNo: string;
  companySOId: string;
  customerName: string;
  customerPOId: string;
  returnType: string;
  status: string;
  creditNoteId?: string;
  creditNoteStatus?: string;
  items: ReturnItem[];
}
type Resp = { success?: boolean; data?: DeliveryReturn[]; nextCursor?: string | null };

const TYPE_LABEL: Record<string, string> = {
  PURE_RETURN: "Pure return",
  REPAIR_REDELIVER: "Repair & re-deliver",
};

export default function DeliveryReturnsPage() {
  const navigate = useNavigate();
  const { data: raw, loading, refresh } = useCachedJson<Resp>("/api/delivery-returns");
  // The grid's search box: it asks the server too once the list is cut.
  const [search, setSearch] = useState("");
  const list = useOlderList<DeliveryReturn>("/api/delivery-returns", raw, search);
  const rows = list.rows;
  const [searchParams, setSearchParams] = useSearchParams();
  const createFrom = searchParams.get("createFrom") || "";
  const [showCreate, setShowCreate] = useState(false);
  // Opened via "Convert to Delivery Return" on a DO → pre-open the create modal.
  useEffect(() => {
    // Opens the create modal when arriving from a DO's "Convert to Delivery
    // Return". It reacts to a URL param CHANGING, so it cannot be a useState
    // initializer — navigating from one DO to another keeps this component
    // mounted and the initializer would never run again.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (createFrom) setShowCreate(true);
  }, [createFrom]);

  // A cut list is not all the returns, so the cards read the server's count.
  const { data: countsResp } = useCachedJson<{ data?: { open: number; inService: number; closed: number } }>(
    list.cut ? "/api/delivery-returns/counts" : null,
  );
  const loadedCounts = useMemo(() => {
    const c = { open: 0, inService: 0, closed: 0 };
    for (const r of rows) {
      const bucket = deliveryReturnBucket(r);
      if (bucket) c[bucket] += 1;
    }
    return c;
  }, [rows]);
  const counts = (list.cut && countsResp?.data) || loadedCounts;
  // "—" until the list has arrived, not "0" (review pass 2 C1-11).
  const countsLoading = (loading && !raw) || (list.cut && !countsResp?.data);

  const columns: Column<DeliveryReturn>[] = [
    { key: "returnNo", label: "Return", width: "130px", sortable: true },
    { key: "customerName", label: "Customer", width: "150px", sortable: true },
    { key: "companySOId", label: "From order", width: "130px", sortable: true },
    { key: "doNo", label: "Original DO", width: "130px", sortable: true },
    // The customer's own numbers — how the office actually finds a return
    // (owner 2026-07-16 asked for SO / Cust PO / Ref on the list).
    {
      key: "customerPOId",
      label: "Cust PO",
      width: "130px",
      sortable: true,
      render: (_v, row) => row.customerPOId || "—",
    },
    {
      key: "reference",
      label: "Ref",
      width: "110px",
      render: (_v, row) => row.items?.[0]?.reference || "—",
    },
    {
      key: "returnType",
      label: "Type",
      width: "150px",
      sortable: true,
      render: (_v, row) =>
        row.returnType ? (TYPE_LABEL[row.returnType] ?? row.returnType) : "—",
    },
    {
      key: "problem",
      label: "Problem",
      width: "160px",
      render: (_v, row) => row.items?.[0]?.problem || "—",
    },
    {
      key: "status",
      label: "Status",
      width: "150px",
      sortable: true,
      render: (_v, row) => {
        const v = deliveryReturnStatus(row);
        return (
          <Badge variant="status" status={v.chip}>
            {v.label}
          </Badge>
        );
      },
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-[#1F1D1B] flex items-center gap-2">
            <Undo2 className="h-5 w-5 text-[#6B5C32]" /> Delivery Returns
          </h1>
          <p className="text-xs text-[#6B7280]">
            Goods returned after delivery — repair &amp; re-deliver, or a pure return with a credit note.
          </p>
        </div>
        <Button variant="primary" onClick={() => setShowCreate(true)}>
          <Plus className="h-4 w-4" /> New return
        </Button>
      </div>

      {showCreate && (
        <CreateReturnModal
          initialDoId={createFrom}
          onClose={() => {
            setShowCreate(false);
            if (createFrom) setSearchParams({}, { replace: true });
          }}
          onCreated={(id) => {
            setShowCreate(false);
            if (createFrom) setSearchParams({}, { replace: true });
            refresh();
            // The source DO's detail page now lists its returns
            // (GET /api/delivery-orders/:id → linkedReturns), so its cached
            // response is stale the moment a return is raised.
            invalidateCachePrefix("/api/delivery-orders");
            navigate(`/delivery-returns/${id}`);
          }}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Card><CardContent className="p-4"><div className="text-2xl font-bold text-[#1F1D1B]">{figureOrDash(countsLoading, counts.open)}</div><div className="text-xs text-[#6B7280]">Open</div></CardContent></Card>
        <Card><CardContent className="p-4"><div className="text-2xl font-bold text-[#6B5C32]">{figureOrDash(countsLoading, counts.inService)}</div><div className="text-xs text-[#6B7280]">Service in progress</div></CardContent></Card>
        <Card><CardContent className="p-4"><div className="text-2xl font-bold text-[#1F1D1B]">{figureOrDash(countsLoading, counts.closed)}</div><div className="text-xs text-[#6B7280]">Resolved</div></CardContent></Card>
      </div>

      <DataGrid<DeliveryReturn>
        columns={columns}
        data={rows}
        keyField="id"
        loading={loading}
        gridId="delivery-returns"
        onRowClick={(row) => navigate(`/delivery-returns/${row.id}`)}
        emptyMessage={list.searchPending ? "Searching older returns…" : "No delivery returns yet."}
        onSearchChange={setSearch}
        alwaysSearchKeys={list.cut ? ["customerName", "companySOId", "doNo", "customerPOId"] : undefined}
      />
      <ShowOlder list={list} />
    </div>
  );
}

interface DoListRow {
  id: string;
  doNo: string;
  customerName: string;
  status: string;
}
interface DoItem {
  id: string;
  productionOrderId: string;
  poNo: string;
  productCode: string;
  productName: string;
  quantity: number;
  // Rich detail carried from the DO so the return + the SV order it spawns show
  // the same spec/variant/fabric/size + SO reference.
  sizeLabel?: string;
  fabricCode?: string;
  specialOrder?: string;
  salesOrderNo?: string;
  // Merged in from /delivery-returns/do-items — the DO's own items don't carry
  // these, and without them two identical lines are indistinguishable.
  customerPO?: string;
  reference?: string;
  // HK-0110: delivered minus earlier non-cancelled returns (from do-items).
  returnableQty?: number;
}
// qty: how many of the line come back (partial returns); defaults to all
// that is still returnable. The server cap stays the authority.
type TickState = Record<string, { on: boolean; problem: string; qty?: number }>;
const returnableOf = (it: DoItem) => it.returnableQty ?? it.quantity;

function CreateReturnModal({
  initialDoId,
  onClose,
  onCreated,
}: {
  initialDoId?: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { toast } = useToast();
  const { data: doRaw } = useCachedJson<{ data?: DoListRow[] }>(
    "/api/delivery-orders?fields=pick&for=return",
  );
  const dos = useMemo(
    () =>
      (doRaw?.data ?? []).filter(
        (d) => d.status === "DELIVERED" || d.status === "INVOICED",
      ),
    [doRaw],
  );
  const [doId, setDoId] = useState("");
  const [items, setItems] = useState<DoItem[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);
  const [ticked, setTicked] = useState<TickState>({});
  const [creating, setCreating] = useState(false);
  // Esc or a backdrop click asks "Discard your changes?" once a line is
  // ticked or a different DO picked; a deep-linked DO loading by itself does
  // not count (review pass 2 C2-1 follow-up).
  const dirty = Object.values(ticked).some((t) => t.on) || (doId !== "" && doId !== (initialDoId ?? ""));
  const guard = useDiscardGuard({ open: true, dirty, busy: creating, onClose });
  // Menu, link, Back or phone swipe ask "Leave without saving?" too (review
  // pass 2 H3-1 follow-up); the jump to the new return after a create doesn't.
  const nav = useNavGuard(dirty, "You have an unsaved delivery return. Leave without saving?");
  // T-006 R10 — the create route is wrapped in withIdempotency server-side; a
  // retry after a lost response must not raise a second return for the same
  // goods (which the R7 cap would then reject as an over-return).
  const createIdem = useIdempotencyKey();

  const pickDo = async (id: string) => {
    setDoId(id);
    setItems([]);
    setTicked({});
    if (!id) return;
    setLoadingItems(true);
    try {
      const res = await fetch(`/api/delivery-orders/${id}`);
      const json = (await res.json()) as { data?: { items?: DoItem[] } };
      const base = json?.data?.items ?? [];
      // The DO's own items carry neither the line's customer PO nor its
      // Reference, so two identical products look identical here and the
      // operator can't tell which to tick (owner 2026-07-16). Merge the refs in
      // from the same loader the create path uses, keyed by productionOrderId.
      // Display-only: the DO row stays the source of id / qty / tick state, and
      // the server resolves the refs again on create regardless.
      try {
        const r2 = await fetch(
          `/api/delivery-returns/do-items?doId=${encodeURIComponent(id)}`,
        );
        const j2 = (await r2.json()) as {
          data?: Array<{
            doItemId?: string;
            productionOrderId?: string;
            customerPO?: string;
            reference?: string;
            returnableQty?: number;
          }>;
        };
        const refs = new Map(
          (j2?.data ?? []).map((x) => [x.productionOrderId ?? "", x]),
        );
        const byLine = new Map((j2?.data ?? []).map((x) => [x.doItemId ?? "", x]));
        setItems(
          base.map((it) => {
            const hit = refs.get(it.productionOrderId ?? "");
            const line = byLine.get(it.id);
            return {
              ...it,
              ...(hit ? { customerPO: hit.customerPO ?? "", reference: hit.reference ?? "" } : {}),
              ...(line && typeof line.returnableQty === "number" ? { returnableQty: line.returnableQty } : {}),
            };
          }),
        );
      } catch {
        setItems(base); // refs are a nicety — never block the return on them
      }
    } catch {
      toast.error("Failed to load the delivery order");
    } finally {
      setLoadingItems(false);
    }
  };

  useEffect(() => {
    // pickDo is async: every setState inside it runs in a promise
    // continuation, not in this effect body. The rule cannot see through the
    // call, so it reports a synchronous set that does not happen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (initialDoId) void pickDo(initialDoId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDoId]);

  const create = async () => {
    const chosen = items.filter((it) => ticked[it.id]?.on);
    if (!doId || chosen.length === 0) {
      toast.error("Pick a delivered DO and tick at least one problem item.");
      return;
    }
    const qtyOf = (it: DoItem) => ticked[it.id]?.qty ?? returnableOf(it);
    const badQty = chosen.find((it) => {
      const q = qtyOf(it);
      return !(Number.isFinite(q) && q > 0 && q <= returnableOf(it));
    });
    if (badQty) {
      toast.error(`${badQty.productCode}: return between 1 and ${returnableOf(badQty)}.`);
      return;
    }
    // Stamp each returned line "already invoiced?" from the source DO status so
    // the detail page shows it correctly and the office knows a Credit Note is
    // needed (an INVOICED DO's returned line was already billed).
    const wasInvoiced =
      (dos.find((d) => d.id === doId)?.status || "").toUpperCase() === "INVOICED";
    setCreating(true);
    try {
      const res = await createIdem.withKey((key) =>
        fetch("/api/delivery-returns", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({
          deliveryOrderId: doId,
          items: chosen.map((it) => ({
            productionOrderId: it.productionOrderId,
            poNo: it.poNo,
            productCode: it.productCode,
            productName: it.productName,
            quantity: qtyOf(it),
            problem: ticked[it.id]?.problem ?? "",
            wasInvoiced,
            sizeLabel: it.sizeLabel ?? "",
            fabricCode: it.fabricCode ?? "",
            specialOrder: it.specialOrder ?? "",
            salesOrderNo: it.salesOrderNo ?? "",
          })),
        }),
        }),
      );
      const json = (await res.json()) as {
        success?: boolean;
        error?: string;
        data?: { id: string };
      };
      if (!res.ok || json?.success === false || !json?.data?.id) {
        toast.error(json?.error || "Failed to create the return");
        return;
      }
      nav.allowNext();
      onCreated(json.data.id);
    } catch {
      toast.error("Network error");
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onMouseDown={guard.onBackdrop}
    >
      <div
        className="bg-white rounded-xl w-full max-w-lg max-h-[85vh] overflow-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-[#E2DDD8]">
          <h2 className="font-semibold text-[#1F1D1B]">New delivery return</h2>
          <button type="button" onClick={onClose} aria-label="Close">
            <X className="h-5 w-5 text-gray-500" />
          </button>
        </div>
        <div className="p-5 space-y-4">
          <div>
            <label className="block text-xs text-[#6B7280] mb-1">Delivered order</label>
            <select
              value={doId}
              onChange={(e) => void pickDo(e.target.value)}
              className="w-full rounded-md border border-[#E2DDD8] bg-white px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-[#6B5C32]/20"
            >
              <option value="">Select a delivered DO…</option>
              {dos.map((d) => (
                <option key={d.id} value={d.id}>{d.doNo} · {d.customerName}</option>
              ))}
            </select>
          </div>

          {loadingItems && (
            <div className="flex justify-center py-4"><Loader2 className="h-6 w-6 animate-spin text-[#6B5C32]" /></div>
          )}

          {items.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-[#6B7280]">Tick the problem items and describe the problem:</p>
              {items.map((it) => {
                const t = ticked[it.id] ?? { on: false, problem: "" };
                return (
                  <div key={it.id} className="border border-[#E2DDD8] rounded-md p-2.5">
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={t.on}
                        disabled={returnableOf(it) <= 0}
                        onChange={(e) => setTicked((p) => ({ ...p, [it.id]: { ...t, on: e.target.checked } }))}
                      />
                      <b>{it.productCode}</b> <span className="text-[#6B7280]">{it.productName}</span>
                      <span className="text-gray-400 ml-auto">
                        {returnableOf(it) < it.quantity ? `${returnableOf(it)} of ×${it.quantity} returnable` : `×${it.quantity}`}
                      </span>
                    </label>
                    {/* Which line IS this? Two identical products on one DO are
                        otherwise the same row twice (owner 2026-07-16: "要不然
                        我怎麼知道要選那個"). Its own order refs + spec tell them
                        apart. */}
                    {(it.salesOrderNo || it.customerPO || it.reference || it.fabricCode || it.sizeLabel || it.specialOrder) && (
                      <div className="mt-1 ml-6 text-[11px] text-[#6B7280]">
                        {[
                          it.salesOrderNo ? `SO ${it.salesOrderNo}` : "",
                          it.customerPO ? `PO ${it.customerPO}` : "",
                          it.reference ? `Ref ${it.reference}` : "",
                          [it.fabricCode, it.sizeLabel].filter(Boolean).join(" · "),
                          it.specialOrder,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                    {t.on && (
                      <label className="mt-2 flex items-center gap-2 text-xs text-[#6B7280]">
                        Qty returned
                        <input
                          type="number"
                          min={1}
                          max={returnableOf(it)}
                          step={1}
                          value={t.qty ?? returnableOf(it)}
                          onChange={(e) => setTicked((p) => ({ ...p, [it.id]: { ...t, qty: Number(e.target.value) } }))}
                          className="w-20 rounded border border-[#E2DDD8] px-2 py-1 text-sm focus:outline-none focus:border-[#6B5C32]"
                        />
                        <span>of {returnableOf(it)}</span>
                      </label>
                    )}
                    {t.on && (
                      <input
                        value={t.problem}
                        onChange={(e) => setTicked((p) => ({ ...p, [it.id]: { ...t, problem: e.target.value } }))}
                        placeholder="What's the problem? (e.g. fabric torn)"
                        className="mt-2 w-full rounded border border-[#E2DDD8] px-2 py-1 text-sm focus:outline-none focus:border-[#6B5C32]"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-[#E2DDD8]">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={creating} onClick={() => void create()}>
            {creating ? "Creating…" : "Create return"}
          </Button>
        </div>
      </div>
    </div>
  );
}
