// ---------------------------------------------------------------------------
// Stock Adjustments — manual qty corrections for RM / WIP / FG inventory.
//
// Multi-row batch entry: operator adds N rows (one per item to adjust),
// fills each in a single horizontal line, then clicks "Submit All". Each
// row becomes one POST /api/stock-adjustments call (parallelised); the
// page reports per-row success/failure so partial failures stay visible.
//
// Each adjustment is a 4-row atomic write on the backend:
//   1. stock_adjustments         — the adjustment record (who / when / why)
//   2. stock_movements           — audit-ledger entry (physical movement)
//   3. cost_ledger               — financial impact (qty × unitCost, signed)
//   4. UPDATE the parent item    — raw_materials / wip_items / fg_batches
//
// Per user 2026-04-28: form must support unlimited rows + compact per-row
// layout (the prior single-form version made batch entry tedious).
// ---------------------------------------------------------------------------
import { useCallback, useMemo, useState, useRef } from "react";
import { Link } from "react-router-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCachedJson, invalidateCachePrefix } from "@/lib/cached-fetch";
import { useOlderList } from "@/lib/use-older-list";
import { ShowOlder } from "@/components/ui/show-older";
import { humanizeError } from "@/lib/humanize-error";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/ui/money-input";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { formatCurrency } from "@/lib/utils";
import { wentToLines, type WentTo } from "@/lib/adjustment-orders";
import { getCurrentUser } from "@/lib/auth";
import { useIdempotencyKeys } from "@/lib/idempotency-key";
import { Plus, Trash2, History, Save } from "lucide-react";
import { useNavGuard } from "@/lib/use-nav-guard";
import { onPhonePage } from "@/lib/phone-page";
import { usePermissions } from "@/lib/use-permission";
import { InfoNote } from "@/components/ui/info-note";
import { AdjustmentsPhone, type PhoneRow } from "./adjustments-phone";
import { loadState } from "./load-state";
import type { FinishedPiece } from "@/lib/order-piece-types";
import { TypedPick } from "@/components/typed-pick";
import { DamagedPieces } from "./DamagedPieces";
import { AddSet, type SetLine } from "./AddSet";
import { OutOrders, type OutChoice } from "./OutOrders";
import type { OutOrders as OutLine } from "@/lib/order-piece-types";
import { ResizableTh } from "@/components/ui/resizable-th";
import { useThWidths } from "@/lib/use-th-widths";
import {
  categoriesFor, changePick, fgLine, finishedProduct, firstPick, missingField, modelKey, onHandOf, shelfQtyOf, specialsFor, spareChoices, wipLine,
  type FgOptions, type PickField, type SpareCatalog, type SpareConfig, type SpareModel, type SpareOnHand, type SparePick,
} from "@/lib/spare-wip-options";

type AdjustmentType = "RM" | "WIP" | "FG";
type AdjustmentReason =
  | "FOUND"
  | "DAMAGED"
  | "COUNT_CORRECTION"
  | "WRITE_OFF"
  | "SERVICE_REPLACEMENT"
  | "OTHER";

type AdjustmentRow = {
  id: string;
  // ADJ-YYMM-NNN human-readable number. Empty string for legacy rows
  // created before the column was added on 2026-04-28.
  adjNo: string;
  type: AdjustmentType;
  itemId: string;
  itemCode: string;
  itemName: string;
  qtyDelta: number;
  unitCostSen: number;
  totalCostSen: number;
  direction: "IN" | "OUT";
  reason: AdjustmentReason;
  notes: string;
  adjustedBy: string;
  adjustedByName: string;
  adjustedAt: string;
  /** Pieces put in without an order: which order took them since. */
  wentTo?: WentTo;
};

type RawMaterialOpt = {
  id: string;
  itemCode: string;
  // GET /api/raw-materials returns `description` (no itemName, no cost).
  description: string;
  balanceQty: number;
  baseUOM?: string;
  // Bug fix 2026-04-28: surface itemGroup so the Adjustments page can
  // offer a category filter ("show only Wood items"), avoiding a
  // 200-row flat dropdown the user had to scroll through.
  itemGroup?: string;
};
// Mirrors what GET /api/inventory/wip ACTUALLY returns (inventory-wip.ts:641).
//
// This used to declare `code` / `type` / `stockQty`, and the route has never
// sent any of the three — it sends `wipCode` / `wipType` / `totalQty`. Only
// `id` and `completedBy` ever lined up. So every option in the picker rendered
// as the literal "()" and, worse, the submitted quantity was `undefined`:
// anyone who HAD used this screen would have posted a broken adjustment. That
// is why `stock_adjustments` has zero rows in production — the feature was
// unusable from the day it shipped.
type WipOpt = {
  id: string;
  wipCode: string;
  wipType: string;
  totalQty: number;
  relatedProduct?: string;
  /** Latest dept the WIP completed at (e.g. FAB_CUT) — the category filter. */
  completedBy?: string;
};
/** Finished pieces with no order, one row per exact build. */
type FgShelfRow = {
  shelfKey: string; productCode: string; productName: string; category: string; sizeLabel: string; fabricCode: string;
  gapInches: number | null; divanHeightInches: number | null; legHeightInches: number | null; specialOrder: string; qty: number;
};
const buildLabel = (f: FgShelfRow): string =>
  [f.productCode, f.sizeLabel, f.fabricCode,
    f.divanHeightInches ? `Divan ${f.divanHeightInches}"` : "", f.gapInches ? `Gap ${f.gapInches}"` : "", f.legHeightInches ? `Leg ${f.legHeightInches}"` : "",
    f.specialOrder].filter(Boolean).join(" · ");

// ---- Per-row form state. One DraftRow per row in the table; the user
// adds as many as needed before clicking Submit All. ----
type DraftRow = {
  // local-only id so React keys stay stable as rows are added/removed
  uid: string;
  type: AdjustmentType;
  itemId: string;
  // Optional category filter for the Item dropdown: itemGroup for RM,
  // department code for WIP, product category for FG. Empty string =
  // show all items. Added 2026-04-28 because the flat 200-row Item
  // dropdown was painful to navigate without grouping.
  category: string;
  // direction toggle stays per-row so RM-IN, WIP-OUT can sit side by side
  direction: "IN" | "OUT";
  // strings while typing so empty-input doesn't snap to 0
  qty: string;
  unitCost: string;
  reason: AdjustmentReason;
  notes: string;
  /** WIP and finished pieces going in: picked from the BOM lists (no free text). */
  spare?: SparePick;
  /** A damaged finished piece of an order: the whole piece goes. */
  piece?: FinishedPiece;
  // submit-state per row so the user can see "Row 3 failed: not enough stock"
  status: "draft" | "saving" | "saved" | "error";
  errorMsg?: string;
};

const REASON_OPTIONS: { value: AdjustmentReason; label: string }[] = [
  { value: "FOUND", label: "Found" },
  { value: "DAMAGED", label: "Damaged" },
  { value: "COUNT_CORRECTION", label: "Count Corr." },
  { value: "WRITE_OFF", label: "Write-Off" },
  // Stock-only part top-ups issued from a Service Case (the case detail's
  // "Stock Top-Up" card posts with this reason + a caseId backlink). The
  // stored value stays SERVICE_REPLACEMENT; only the label was renamed.
  { value: "SERVICE_REPLACEMENT", label: "Service top-up" },
  { value: "OTHER", label: "Other" },
];

// FG removed (cross-audit #10): the FG row passed a product id where the backend
// expected an fg_batches id (→ 404), and fg_batches isn't the FG system-of-record
// anyway (on-hand is derived from production + DO / fg_units). The control was
// dead/misleading. A real FG write-off needs its own grain — out of scope here.
// The backend has accepted all three since it shipped (stock-adjustments.ts:75
// `VALID_TYPES = ["RM","WIP","FG"]`); the picker just never offered FG.
const TYPE_OPTIONS: AdjustmentType[] = ["RM", "WIP", "FG"];

function newDraftRow(): DraftRow {
  return {
    uid: `r-${Math.random().toString(36).slice(2, 9)}`,
    type: "RM",
    itemId: "",
    category: "",
    direction: "OUT",
    qty: "",
    unitCost: "",
    reason: "COUNT_CORRECTION",
    notes: "",
    status: "draft",
  };
}

const SPARE_COLS: { key: PickField | "specials"; label: string }[] = [
  { key: "model", label: "Item" },
  { key: "part", label: "Part" },
  { key: "dept", label: "Completed by" },
  { key: "size", label: "Size" },
  { key: "height", label: "Height" },
  { key: "divan", label: "Divan" },
  { key: "gap", label: "Gap" },
  { key: "leg", label: "Leg" },
  { key: "fabric", label: "Fabric" },
  { key: "specials", label: "Special" },
];
const HEADS = ["#", "Type", "Category", ...SPARE_COLS.map((c) => c.label), "On Hand", "Dir", "Qty", "Unit Cost", "Reason", "Notes", "Impact", ""];
const WIDTHS = [28, 64, 104, 84, 158, 112, 92, 66, 62, 62, 74, 104, 130, 74, 76, 62, 84, 110, 110, 88, 48];
const CATEGORY_LABEL: Record<string, string> = { SOFA: "Sofa", BEDFRAME: "Bedframe", DIVAN: "Divan", ACCESSORY: "Accessory" };

function dateLabel(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-MY", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function StockAdjustmentsPage() {
  const { toast } = useToast();
  const user = getCurrentUser();

  const [rows, setRows] = useState<DraftRow[]>([newDraftRow()]);
  const [submitting, setSubmitting] = useState(false);
  const [phone] = useState(onPhonePage);
  const { hasPermission, loading: permissionsLoading } = usePermissions();
  const [damaged, setDamaged] = useState(false);
  const [adding, setAdding] = useState(false);
  /** OUT rows that need pieces of orders: asked before anything is saved. */
  const [outAsk, setOutAsk] = useState<{ uids: string[]; lines: OutLine[] } | null>(null);
  const cols = useThWidths(WIDTHS);
  // Leaving by menu, link, Back or phone swipe with a row typed but not
  // posted asks "Leave without saving?" (review pass 2 H3-1 follow-up). A
  // post that went through leaves one blank row, which does not count.
  useNavGuard(
    rows.some((r) => r.status !== "saved" && Boolean(r.itemId || r.qty.trim() || r.unitCost.trim() || r.notes.trim())),
    "You have stock adjustments that are not posted. Leave without saving?",
  );
  // C1-7 (review pass 2): one key per row, so a retried row replays its own
  // adjustment instead of making a second one.
  const adjIdem = useIdempotencyKeys();

  // ---- always fetch all 3 lists so any row can switch type freely ----
  // FG comes from /api/inventory's finishedProducts (the product master),
  // not /api/inventory/fg-batches - that endpoint never existed and was
  // returning 404 / empty, leaving the FG dropdown blank. Bug fix
  // 2026-04-28 per user.
  const { data: rmResp, error: rmError, refresh: refreshRm } = useCachedJson<{ data?: RawMaterialOpt[] }>("/api/raw-materials?status=ACTIVE");
  const { data: wipResp, error: wipError, refresh: refreshWip } = useCachedJson<{ data?: WipOpt[] }>("/api/inventory/wip");
  // ---- dead stock lists: models and settings once, one model's parts when a row picks it ----
  const { data: modelsResp } = useCachedJson<{ data?: { models: SpareCatalog["models"]; config: SpareConfig } }>("/api/stock-adjustments/spare-options");
  const { data: fgResp } = useCachedJson<{ data?: FgOptions }>("/api/stock-adjustments/fg-options");
  const { data: shelfResp, error: shelfError, refresh: refreshShelf } = useCachedJson<{ data?: FgShelfRow[] }>("/api/stock-adjustments/fg-shelf", 30);
  const { data: onHandResp } = useCachedJson<{ data?: SpareOnHand[] }>("/api/stock-adjustments/spare-on-hand", 30);
  const [loaded, setLoaded] = useState<SpareCatalog["loaded"]>({});
  const catalog = useMemo<SpareCatalog | null>(
    () => (modelsResp?.data && fgResp?.data ? { ...modelsResp.data, fg: fgResp.data, loaded } : null),
    [modelsResp, fgResp, loaded],
  );
  const shelfList = useMemo(() => shelfResp?.data ?? [], [shelfResp]);
  const spareOnHand = useMemo(() => onHandResp?.data ?? [], [onHandResp]);
  // History dates (Malaysia days). Both empty = the newest 500.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const range = new URLSearchParams([["from", from], ["to", to]].filter(([, v]) => v)).toString();
  const historyUrl = `/api/stock-adjustments${range ? `?${range}` : ""}`;
  const { data: historyResp, loading: historyLoading, error: historyError, refresh: refreshHistory } = useCachedJson<{
    data?: AdjustmentRow[];
    nextCursor?: string | null;
  }>(historyUrl);
  const older = useOlderList<AdjustmentRow>(historyUrl, historyResp);

  const rmList = useMemo(
    () => (rmResp?.data ?? []).filter((r) => !r.itemCode.includes("~MERGED~")),
    [rmResp],
  );
  const wipList = useMemo(() => wipResp?.data ?? [], [wipResp]);
  const history = older.rows;
  const dateFields = (
    <div className="flex flex-wrap items-center gap-2">
      {([["From", from, setFrom], ["To", to, setTo]] as const).map(([label, value, set]) => (
        <label key={label} className="flex items-center gap-1 text-xs text-[#6B7280]">
          {label}
          <Input type="date" value={value} onChange={(e) => set(e.target.value)} className="h-7 w-36 text-xs px-2" />
        </label>
      ))}
    </div>
  );

  // Window the adjustment-history table so a long ledger stays light.
  const historyScrollRef = useRef<HTMLDivElement>(null);
  const historyRowVirtualizer = useVirtualizer({
    count: history.length,
    getScrollElement: () => historyScrollRef.current,
    estimateSize: () => 37,
    overscan: 12,
  });

  // ---- per-row mutators ----
  function patchRow(uid: string, p: Partial<DraftRow>) {
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, ...p } : r)));
  }
  function addRow() {
    setRows((prev) => [...prev, newDraftRow()]);
  }
  function addDamaged(pieces: FinishedPiece[]) {
    setDamaged(false);
    setRows((prev) => [
      ...prev.filter((r) => r.itemId || r.spare || r.piece || r.qty || r.notes),
      ...pieces.map((piece): DraftRow => ({ ...newDraftRow(), type: "WIP", itemId: piece.jobCardId, qty: String(piece.qty), reason: "DAMAGED", piece })),
    ]);
  }
  function addSet(lines: SetLine[]) {
    setAdding(false);
    setRows((prev) => [
      ...prev.filter((r) => r.itemId || r.spare || r.piece || r.qty || r.notes),
      ...lines.map((l): DraftRow => ({ ...newDraftRow(), ...l, reason: l.direction === "IN" ? "FOUND" : "COUNT_CORRECTION" })),
    ]);
  }
  function cloneRow(uid: string) {
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.uid === uid);
      if (idx < 0) return prev;
      const clone: DraftRow = {
        ...prev[idx],
        uid: `r-${Math.random().toString(36).slice(2, 9)}`,
        status: "draft",
        errorMsg: undefined,
      };
      return [...prev.slice(0, idx + 1), clone, ...prev.slice(idx + 1)];
    });
  }
  function removeRow(uid: string) {
    setRows((prev) => (prev.length === 1 ? prev : prev.filter((r) => r.uid !== uid)));
  }

  function onSelectItem(uid: string, itemId: string) {
    patchRow(uid, { itemId, status: "draft", errorMsg: undefined });
  }

  // One submission id per draft: the server never saves the same one twice.
  const bulkIds = useRef(new Map<string, string>());

  /** Loads a model's parts once, then fills the rows that were waiting for it. */
  const loadModel = useCallback(async (base: SpareCatalog, category: string, model: string) => {
    const key = modelKey(category, model);
    if (!model || base.loaded[key]) return;
    try {
      const res = await fetch(`/api/stock-adjustments/spare-options?category=${encodeURIComponent(category)}&model=${encodeURIComponent(model)}`);
      const j = (await res.json()) as { data?: SpareModel; error?: string };
      if (!res.ok || !j.data) throw new Error(j.error ?? "");
      const data = j.data;
      setLoaded((prev) => ({ ...prev, [key]: data }));
      setRows((prev) => prev.map((r) =>
        r.spare && !r.spare.finished && r.spare.category === category && r.spare.model === model
          ? { ...r, spare: changePick({ ...base, loaded: { ...base.loaded, [key]: data } }, r.spare, {}) }
          : r));
    } catch {
      toast.error(`Couldn't load the parts of ${model}. Pick the item again.`);
    }
  }, [toast]);

  function onChangeType(uid: string, type: AdjustmentType) {
    // WIP and FG going in are picked from the BOM; the next order that fits takes them.
    const spare = type !== "RM" && catalog ? firstPick(catalog, "SOFA", type === "FG") : undefined;
    if (catalog && spare && type === "WIP") void loadModel(catalog, spare.category, spare.model);
    patchRow(uid, { type, itemId: "", category: "", unitCost: "", spare, direction: spare ? "IN" : "OUT", reason: spare ? "FOUND" : "COUNT_CORRECTION", status: "draft", errorMsg: undefined });
  }
  function pickSpare(row: DraftRow, change: Partial<SparePick>) {
    if (!catalog || !row.spare) return;
    const spare = change.category ? firstPick(catalog, change.category, row.spare.finished) : changePick(catalog, row.spare, change);
    if (!spare.finished) void loadModel(catalog, spare.category, spare.model);
    patchRow(row.uid, { spare, status: "draft", errorMsg: undefined });
  }

  // ---- derived per row ----
  // `qty` is the item's CURRENT on-hand balance. RM (`balanceQty`) and WIP
  // (`totalQty`) are real ledger figures; FG has no computed balance on this
  // payload, so it is `null` and the cell reads "—" instead of "0 unit".
  function rowSelected(row: DraftRow): {
    code: string;
    name: string;
    qty: number | null;
    uom: string;
  } | null {
    if (!row.itemId && !row.spare) return null;
    if (row.piece) return { code: row.piece.wipCode, name: row.piece.poNo, qty: row.piece.qty, uom: "pc" };
    if (row.type === "RM") {
      const r = rmList.find((x) => x.id === row.itemId);
      return r
        ? { code: r.itemCode, name: r.description, qty: r.balanceQty, uom: r.baseUOM || "PCS" }
        : null;
    }
    if (row.spare) {
      const p = row.spare;
      if (!p.finished) return { code: p.model, name: p.part, qty: onHandOf(spareOnHand, p), uom: "pc" };
      const code = catalog ? finishedProduct(catalog.fg, p)?.productCode ?? "" : "";
      return { code, name: p.model, qty: catalog ? shelfQtyOf(shelfList, fgLine(catalog.fg, p)) : 0, uom: "pc" };
    }
    if (row.type === "WIP") {
      const w = wipList.find((x) => x.id === row.itemId);
      return w ? { code: w.wipCode, name: w.wipType, qty: w.totalQty, uom: "pc" } : null;
    }
    const f = shelfList.find((x) => x.shelfKey === row.itemId);
    return f ? { code: f.productCode, name: f.productName, qty: f.qty, uom: "pc" } : null;
  }

  function rowSignedDelta(row: DraftRow): number {
    const n = Number(row.qty) || 0;
    return row.direction === "IN" ? Math.abs(n) : -Math.abs(n);
  }
  function rowTotalCost(row: DraftRow): number {
    const n = Number(row.qty) || 0;
    return Math.round(Math.abs(n) * (Number(row.unitCost) || 0));
  }
  function rowReady(row: DraftRow): boolean {
    if (row.type !== "RM") {
      const picked = row.spare ? !!catalog && missingField(catalog, row.spare) === null : !!row.itemId;
      return picked && Number.isInteger(Number(row.qty)) && Number(row.qty) > 0 && !!row.reason;
    }
    // RM stock-in needs a cost (server refuses 0: it becomes a FIFO layer).
    const costOk = row.direction !== "IN" || Number(row.unitCost) > 0;
    return !!row.itemId && Number(row.qty) > 0 && !!row.reason && costOk;
  }

  // ---- aggregate footer ----
  const readyCount = rows.filter(rowReady).length;
  const totalImpact = rows.reduce((acc, r) => {
    if (!rowReady(r)) return acc;
    const tc = rowTotalCost(r);
    return acc + (r.direction === "IN" ? tc : -tc);
  }, 0);

  // ---- submit all ready rows in parallel; per-row state shows pass/fail ----
  const wipLineOf = (r: DraftRow) => (r.piece ? { jobCardId: r.piece.jobCardId } : r.spare ? wipLine(r.spare) : { wipItemId: r.itemId });
  const bodyOf = (r: DraftRow, line: object) => ({ ...line, direction: r.direction, qty: Number(r.qty), reason: r.reason, notes: r.notes || undefined });

  /** Out of stock that orders own: say which orders first. True = go on. */
  async function askOutOrders(ready: DraftRow[]): Promise<boolean> {
    const group = ready.filter((r) => r.type === "WIP");
    if (!group.some((r) => r.direction === "OUT" && !r.piece)) return true;
    try {
      const res = await fetch("/api/stock-adjustments/wip-out-orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lines: group.map((r) => bodyOf(r, wipLineOf(r))) }) });
      const j = (await res.json()) as { success?: boolean; data?: OutLine[] };
      // A wrong line is refused by the save itself, with the reason on its row.
      if (!res.ok || !j.data?.length) return true;
      setOutAsk({ uids: group.map((r) => r.uid), lines: j.data });
      return false;
    } catch { return true; }
  }

  async function handleSubmitAll(chosen?: Map<string, OutChoice>) {
    const ready = rows.filter(rowReady);
    if (ready.length === 0) {
      toast.warning("No complete rows to submit. Fill item / qty / reason (and unit cost for RM stock-in) on at least one row.");
      return;
    }
    setSubmitting(true);
    if (!chosen && !(await askOutOrders(ready))) { setSubmitting(false); return; }
    setRows((prev) =>
      prev.map((r) => (rowReady(r) ? { ...r, status: "saving" as const } : r)),
    );
    // WIP rows go together and FG rows go together: all of a group is saved, or none.
    const bulkResults: { uid: string; ok: boolean; msg?: string; code?: string }[] = [];
    const postGroup = async (group: DraftRow[], url: string, toLines: (r: DraftRow) => object[]) => {
      if (!group.length) return;
      const own = group.flatMap((r) => toLines(r).map((line) => ({ uid: r.uid, line })));
      const lines = own.map((x) => x.line);
      // The id belongs to these exact lines, so a retry after a lost reply is
      // not saved twice and a corrected line is a new save.
      const draft = `${url}|${group.map((r) => r.uid).join(",")}|${JSON.stringify(lines)}`;
      const requestId = bulkIds.current.get(draft) ?? crypto.randomUUID();
      bulkIds.current.set(draft, requestId);
      try {
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId, lines }) });
        const j = (await res.json()) as { success?: boolean; error?: string; notes?: string[]; errors?: { line: number; message: string }[] };
        for (const n of j.notes ?? []) toast.success(n);
        const ok = res.ok && !!j.success;
        const why = new Map<string, string>();
        for (const e of j.errors ?? []) { const uid = own[e.line - 1]?.uid ?? ""; why.set(uid, [why.get(uid), e.message].filter(Boolean).join(" ")); }
        const rest = why.size ? "Not saved: another row needs fixing first." : j.error ?? "Couldn't save. Please try again.";
        group.forEach((r) => bulkResults.push(ok ? { uid: r.uid, ok } : { uid: r.uid, ok, msg: why.get(r.uid) ?? rest }));
      } catch (e) {
        for (const r of group) bulkResults.push({ uid: r.uid, ok: false, msg: humanizeError(e, "Network problem — please try again.") });
      }
    };
    await postGroup(ready.filter((r) => r.type === "WIP"), "/api/stock-adjustments/wip-bulk", (r) => {
      const c = chosen?.get(r.uid), line = bodyOf(r, wipLineOf(r));
      return !c ? [line] : [
        ...(c.have > 0 ? [{ ...line, qty: c.have }] : []),
        ...c.jobCardIds.map((jobCardId) => ({ jobCardId, direction: "OUT", reason: r.reason, notes: r.notes || undefined })),
        ...(c.left > 0 ? [{ ...line, direction: "IN", qty: c.left, reason: "COUNT_CORRECTION", notes: "Left over from a pair taken out" }] : []),
      ];
    });
    await postGroup(ready.filter((r) => r.type === "FG"), "/api/stock-adjustments/fg-bulk", (r) => [bodyOf(r, r.spare && catalog ? fgLine(catalog.fg, r.spare) : { shelfKey: r.itemId })]);
    const others: { uid: string; ok: boolean; msg?: string; code?: string }[] = await Promise.all(
      ready.filter((r) => r.type === "RM").map(async (row) => {
        const sel = rowSelected(row);
        try {
          const res = await adjIdem.withKey(`row:${row.uid}`, (key) =>
            fetch("/api/stock-adjustments", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Idempotency-Key": key },
              body: JSON.stringify({
                type: row.type,
                itemId: row.itemId,
                qtyDelta: rowSignedDelta(row),
                unitCostSen: Number(row.unitCost) || 0,
                reason: row.reason,
                notes: row.notes || null,
                adjustedBy: user?.id ?? null,
                adjustedByName: user?.displayName ?? user?.email ?? null,
              }),
            }),
          );
          const data = (await res.json()) as { success?: boolean; error?: string };
          if (!res.ok || !data?.success) {
            return { uid: row.uid, ok: false, msg: humanizeError({ status: res.status, message: data?.error }, "Couldn't save. Please try again."), code: sel?.code };
          }
          return { uid: row.uid, ok: true, code: sel?.code };
        } catch (e) {
          return {
            uid: row.uid,
            ok: false,
            msg: humanizeError(e, "Network problem — please try again."),
            code: sel?.code,
          };
        }
      }),
    );

    const results = [...bulkResults, ...others];

    // ---- mark per-row results, then drop the saved rows from the table
    // and replace with a single fresh blank row (so the page is reusable
    // immediately for the next batch). Failed rows STAY so the user can
    // fix and retry.
    const failedUids = new Set(results.filter((r) => !r.ok).map((r) => r.uid));
    setRows((prev) => {
      const surviving = prev.map((r) => {
        if (failedUids.has(r.uid)) {
          const fail = results.find((x) => x.uid === r.uid);
          return { ...r, status: "error" as const, errorMsg: fail?.msg };
        }
        return r;
      });
      const remaining = surviving.filter((r) => !ready.some((rd) => rd.uid === r.uid && r.status !== "error"));
      // If everything passed, leave one blank row; otherwise leave the failures.
      if (remaining.length === 0) return [newDraftRow()];
      return remaining;
    });

    setSubmitting(false);
    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    if (okCount && !failCount) toast.success(`Posted ${okCount} adjustment(s)`);
    else if (okCount && failCount) toast.warning(`${okCount} posted · ${failCount} failed (fix the red rows)`);
    else toast.error(`All ${failCount} row(s) failed`);

    invalidateCachePrefix("/api/raw-materials");
    invalidateCachePrefix("/api/inventory");
    invalidateCachePrefix("/api/stock-adjustments");
    invalidateCachePrefix("/api/stock-count");
    invalidateCachePrefix("/api/order-pieces");
    invalidateCachePrefix("/api/work-orders");
    invalidateCachePrefix("/api/delivery-orders");
    invalidateCachePrefix("/api/production-orders");
    refreshHistory();
  }

  function phoneRow(r: DraftRow): PhoneRow {
    const spare = r.spare;
    const shelf = r.type === "RM" || spare || r.piece ? null
      : r.type === "WIP"
        ? wipList.map((w) => ({ id: w.id, label: `${w.wipCode} · on hand ${w.totalQty}` }))
        : shelfList.map((f) => ({ id: f.shelfKey, label: `${buildLabel(f)} · on hand ${f.qty}` }));
    const lists = !spare || !catalog || r.piece ? null : [
      { key: "category", label: "Category", value: spare.category, options: categoriesFor(catalog, spare.finished).map((c) => ({ value: c, label: CATEGORY_LABEL[c] ?? c })) },
      ...SPARE_COLS.flatMap(({ key, label }) => {
        if (key === "specials") return [];
        const options = spareChoices(catalog, spare)[key];
        return options.length === 0 ? [] : [{ key, label, value: spare[key], options }];
      }),
    ];
    return {
      uid: r.uid, kind: r.type, direction: r.direction, qty: r.qty, unitCost: r.unitCost, reason: r.reason, notes: r.notes, itemId: r.itemId,
      picked: rowSelected(r),
      fixed: r.piece ? `Damaged: ${r.piece.wipCode} · ${r.piece.poNo} · ${r.piece.customer} · quantity ${r.qty}` : null,
      lists, shelf,
      error: r.status === "error" ? r.errorMsg ?? "Not saved" : undefined,
    };
  }

  // ---- shared styling for the inline <select> elements (rows are too
  // narrow for the standard form-row padding so we shrink to text-xs). ----
  const sel =
    "w-full rounded border border-[#E2DDD8] bg-white px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#6B5C32]/20";

  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold text-[#1F1D1B]">Stock Adjustments</h1>
          <InfoNote label="What an adjustment does">
            Corrects on-hand quantities for raw materials, parts (WIP) and finished items (FG). Parts and finished items going in are dead
            stock: an open order that fits takes them at once, else the next one. A part going out comes off dead stock first, then off the
            orders with the latest delivery.
          </InfoNote>
        </div>
      </div>

      {phone ? (
        <AdjustmentsPhone
          rows={rows.map(phoneRow)}
          load={{
            items: loadState(!!rmResp, rmError),
            lists: loadState(!!wipResp && !!shelfResp, wipError ?? shelfError),
            history: loadState(!!historyResp, historyError),
          }}
          onRetry={(what) => {
            if (what === "items") refreshRm();
            else if (what === "history") refreshHistory();
            else { refreshWip(); refreshShelf(); }
          }}
          onDuplicate={cloneRow}
          items={rmList.map((r) => ({ id: r.id, code: r.itemCode, name: r.description, onHand: r.balanceQty, uom: r.baseUOM || "PCS" }))}
          reasons={REASON_OPTIONS.map((r) => (r.value === "COUNT_CORRECTION" ? { ...r, label: "Count correction" } : r))}
          busy={submitting}
          ready={readyCount}
          canSave={permissionsLoading ? null : hasPermission("inventory", "create")}
          onKind={onChangeType}
          onPatch={(uid, p) => patchRow(uid, { ...(p as Partial<DraftRow>), status: "draft", errorMsg: undefined })}
          onList={(uid, key, value) => {
            const row = rows.find((r) => r.uid === uid);
            if (row) pickSpare(row, { [key]: value });
          }}
          onRemove={removeRow}
          onAdd={addRow}
          onDamaged={() => setDamaged(true)}
          onSet={catalog ? () => setAdding(true) : null}
          onSave={() => void handleSubmitAll()}
          history={history.map((h) => ({
            id: h.id, when: dateLabel(h.adjustedAt), code: h.itemCode, name: h.itemName, qty: h.direction === "IN" ? Math.abs(h.qtyDelta) : -Math.abs(h.qtyDelta),
            reason: REASON_OPTIONS.find((r) => r.value === h.reason)?.label ?? h.reason, by: h.adjustedByName, notes: h.notes, went: wentToLines(h.wentTo),
          }))}
          historyDates={dateFields}
          historyOlder={<ShowOlder list={older} />}
          historyEmpty={range ? "No adjustments in these dates." : "No adjustments yet."}
        />
      ) : (
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <CardTitle>New Adjustments ({rows.length})</CardTitle>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setDamaged(true)} disabled={submitting} title="Pick finished pieces of orders that cannot be used">
                Damaged piece
              </Button>
              <Button variant="outline" size="sm" onClick={() => setAdding(true)} disabled={submitting || !catalog} title="Tick all the pieces of a set, pick the size and fabric once">
                Add set
              </Button>
              <Button variant="outline" size="sm" onClick={addRow} disabled={submitting}>
                <Plus className="h-3.5 w-3.5" /> Add Row
              </Button>
              <Button
                onClick={() => void handleSubmitAll()}
                disabled={submitting || readyCount === 0}
                className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]"
                size="sm"
              >
                <Save className="h-3.5 w-3.5" />
                {submitting ? "Saving..." : `Submit All (${readyCount})`}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="text-xs" style={{ tableLayout: "fixed", width: cols.total }}>
            <colgroup>{cols.widths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
            <thead>
              <tr className="border-b border-[#E2DDD8] text-left text-[10px] uppercase text-[#6B7280]">
                {HEADS.map((h, i) => <ResizableTh key={i} index={i} cols={cols} label={h} className={h === "On Hand" || h === "Impact" ? "text-right" : ""} />)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => {
                const sel_ = rowSelected(row);
                const impact = rowReady(row) ? rowTotalCost(row) : 0;
                const isError = row.status === "error";
                return (
                  <tr
                    key={row.uid}
                    className={`border-b border-[#F0ECE9] ${isError ? "bg-[#FBF3F1]" : ""}`}
                  >
                    <td className="py-1 px-1 text-[10px] text-[#9CA3AF]">{idx + 1}</td>
                    <td className="py-1 px-1">
                      <select
                        value={row.type}
                        onChange={(e) =>
                          onChangeType(row.uid, e.target.value as AdjustmentType)
                        }
                        className={sel}
                        disabled={submitting || !!row.piece}
                      >
                        {TYPE_OPTIONS.map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1 px-1">
                      {row.piece ? <span>{row.piece.deptName}</span> : row.spare ? (
                        <select aria-label="Category" value={row.spare.category} onChange={(e) => pickSpare(row, { category: e.target.value })} className={sel} disabled={submitting}>
                          {(catalog ? categoriesFor(catalog, row.spare.finished) : []).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c] ?? c}</option>)}
                        </select>
                      ) : (<>
                      {/* Category filter - scopes the Item dropdown.
                          RM=itemGroup, WIP=completedBy dept, FG=category. */}
                      <select
                        value={row.category}
                        onChange={(e) => patchRow(row.uid, { category: e.target.value, itemId: "" })}
                        className={sel}
                        disabled={submitting}
                      >
                        <option value="">All</option>
                        {row.type === "RM" &&
                          Array.from(new Set(rmList.map((r) => r.itemGroup).filter((g): g is string => !!g))).sort().map((g) => (
                            <option key={g} value={g}>{g}</option>
                          ))}
                        {row.type === "WIP" &&
                          Array.from(new Set(wipList.map((w) => w.completedBy ?? w.wipType).filter((g): g is string => !!g))).sort().map((g) => (
                            <option key={g} value={g}>{g}</option>
                          ))}
                        {row.type === "FG" &&
                          ["BEDFRAME", "SOFA", "ACCESSORY"].map((g) => (
                            <option key={g} value={g}>{g[0] + g.slice(1).toLowerCase()}</option>
                          ))}
                      </select>
                      </>)}
                    </td>
                    {row.piece ? (
                      <td className="py-1 px-1" colSpan={SPARE_COLS.length}>
                        <b className="font-medium">{row.piece.wipCode}</b> · {row.piece.poNo} · {row.piece.customer} · made by {row.piece.madeBy || "—"}
                      </td>
                    ) : row.spare ? SPARE_COLS.map(({ key, label }) => {
                      const spare = row.spare!;
                      if (key === "specials") {
                        const known = catalog ? specialsFor(catalog, spare) : [];
                        // Pick one to add it, pick it again to take it off.
                        return (
                          <td key={key} className="py-1 px-1">
                            <select aria-label={label} title={spare.specials.join("; ") || undefined} value="" className={sel} disabled={submitting}
                              onChange={(e) => { const v = e.target.value; pickSpare(row, { specials: v === "none" ? [] : spare.specials.includes(v) ? spare.specials.filter((s) => s !== v) : [...spare.specials, v] }); }}>
                              <option value="" hidden>{spare.specials.join("; ") || "None"}</option>
                              <option value="none">None</option>
                              {known.map((o) => <option key={o} value={o}>{spare.specials.includes(o) ? `✓ ${o}` : o}</option>)}
                            </select>
                          </td>
                        );
                      }
                      const options = catalog ? spareChoices(catalog, spare)[key] : [];
                      const waiting = key === "part" && options.length === 0 && !!spare.model;
                      return (
                        <td key={key} className="py-1 px-1">
                          {options.length === 0 ? <span className="text-[#9CA3AF]">{waiting ? "Loading…" : "—"}</span> : key === "fabric" ? (
                            <TypedPick label={label} value={spare.fabric} options={options} onChange={(fabric) => pickSpare(row, { fabric })} className={sel} disabled={submitting} />
                          ) : (
                            <select aria-label={label} value={spare[key]} onChange={(e) => pickSpare(row, { [key]: e.target.value })} className={sel} disabled={submitting}>
                              {!options.some((o) => o.value === spare[key]) && <option value="" hidden>Pick…</option>}
                              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                          )}
                        </td>
                      );
                    }) : (
                    <td className="py-1 px-1" colSpan={SPARE_COLS.length}>
                      <select
                        value={row.itemId}
                        onChange={(e) => onSelectItem(row.uid, e.target.value)}
                        className={sel}
                        disabled={submitting}
                      >
                        <option value="">Select…</option>
                        {row.type === "RM" &&
                          rmList
                            .filter((r) => !row.category || r.itemGroup === row.category)
                            .map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.itemCode} — {r.description}
                              </option>
                            ))}
                        {row.type === "WIP" &&
                          wipList
                            .filter((w) => !row.category || (w.completedBy ?? w.wipType) === row.category)
                            .map((w) => (
                              <option key={w.id} value={w.id}>
                                {w.wipCode}
                                {w.relatedProduct ? ` · ${w.relatedProduct}` : ""}
                                {` · on hand ${w.totalQty}`}
                              </option>
                            ))}
                        {row.type === "FG" &&
                          shelfList
                            .filter((f) => !row.category || f.category === row.category)
                            .map((f) => (
                              <option key={f.shelfKey} value={f.shelfKey}>
                                {`${buildLabel(f)} · on hand ${f.qty}`}
                              </option>
                            ))}
                      </select>
                    </td>
                    )}
                    <td className="py-1 px-1 text-right font-mono text-[11px] text-[#6B7280]">
                      {sel_ && sel_.qty !== null
                        ? `${sel_.qty} ${sel_.uom}`
                        : "—"}
                    </td>
                    <td className="py-1 px-1">
                      <select
                        value={row.direction}
                        onChange={(e) =>
                          patchRow(row.uid, { direction: e.target.value as "IN" | "OUT", status: "draft", errorMsg: undefined })
                        }
                        className={sel}
                        disabled={submitting || !!row.piece}
                      >
                        <option value="IN">+ In</option>
                        <option value="OUT">− Out</option>
                      </select>
                    </td>
                    <td className="py-1 px-1">
                      <Input
                        type="number" onFocus={(e) => e.currentTarget.select()}
                        min="0"
                        step="0.001"
                        value={row.qty}
                        onChange={(e) => patchRow(row.uid, { qty: e.target.value })}
                        placeholder="0"
                        className="h-7 text-xs px-2"
                        disabled={submitting || !!row.piece}
                      />
                    </td>
                    <td className="py-1 px-1">
                      {row.type !== "RM" ? <span className="text-[#9CA3AF]" title="Dead stock is kept as a quantity only. It does not change the P&L.">—</span> : (
                      // row.unitCost stays in sen; MoneyInput speaks RM.
                      <MoneyInput
                        value={row.unitCost ? Number(row.unitCost) / 100 : null}
                        onChange={(rm) => patchRow(row.uid, { unitCost: rm == null ? "" : String(Math.round(rm * 100)) })}
                        placeholder="RM"
                        className="h-7 text-xs px-2"
                        disabled={submitting}
                      />
                      )}
                    </td>
                    <td className="py-1 px-1">
                      <select
                        aria-label="Reason"
                        value={row.reason}
                        onChange={(e) =>
                          patchRow(row.uid, { reason: e.target.value as AdjustmentReason })
                        }
                        className={sel}
                        disabled={submitting || !!row.piece}
                      >
                        {REASON_OPTIONS.map((r) => (
                          <option key={r.value} value={r.value}>{r.label}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1 px-1">
                      <Input
                        type="text"
                        value={row.notes}
                        onChange={(e) => patchRow(row.uid, { notes: e.target.value })}
                        placeholder="optional"
                        className="h-7 text-xs px-2"
                        disabled={submitting}
                      />
                    </td>
                    <td
                      className={`py-1 px-1 text-right font-mono text-[11px] ${
                        row.direction === "IN" ? "text-[#4F7C3A]" : "text-[#9A3A2D]"
                      }`}
                    >
                      {rowReady(row) && row.type === "RM"
                        ? `${row.direction === "IN" ? "+" : "−"}${formatCurrency(impact)}`
                        : ""}
                    </td>
                    <td className="py-1 px-1 text-right">
                      <div className="flex items-center gap-1 justify-end">
                        <button
                          type="button"
                          onClick={() => cloneRow(row.uid)}
                          disabled={submitting || !!row.piece}
                          title="Duplicate row"
                          className="text-[#9CA3AF] hover:text-[#1F1D1B]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeRow(row.uid)}
                          disabled={submitting || rows.length === 1}
                          title="Remove row"
                          className="text-[#9A3A2D] hover:text-[#7A2E24] disabled:text-[#E2DDD8]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Per-row error messages live below the table so failing rows
              show their reason without bloating the row layout. */}
          {rows.some((r) => r.status === "error") && (
            <div className="mt-3 space-y-1">
              {rows
                .map((r, idx) => ({ r, idx }))
                .filter(({ r }) => r.status === "error")
                .map(({ r, idx }) => (
                  <div
                    key={r.uid}
                    className="text-[11px] text-[#7A2E24] bg-[#FBF3F1] border border-[#E8B2A1] rounded px-3 py-1.5"
                  >
                    Row {idx + 1}: {r.errorMsg ?? "Failed"}
                  </div>
                ))}
            </div>
          )}

          {/* Aggregate footer — total cost impact of all ready rows. */}
          {readyCount > 0 && (
            <div className="mt-3 flex items-center justify-end gap-4 text-xs text-[#6B7280] border-t border-[#E2DDD8] pt-2">
              <span>
                <span className="text-[#9CA3AF]">Ready: </span>
                <span className="font-medium text-[#1F1D1B]">{readyCount}</span> /{" "}
                {rows.length}
              </span>
              <span>
                <span className="text-[#9CA3AF]">Net cost impact: </span>
                <span
                  className={`font-medium ${
                    totalImpact >= 0 ? "text-[#4F7C3A]" : "text-[#9A3A2D]"
                  }`}
                >
                  {totalImpact >= 0 ? "+" : "−"}
                  {formatCurrency(Math.abs(totalImpact))}
                </span>
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      )}

      {damaged && <DamagedPieces taken={new Set(rows.flatMap((r) => (r.piece ? [r.piece.jobCardId] : [])))} onAdd={addDamaged} onClose={() => setDamaged(false)} />}

      {adding && catalog && <AddSet catalog={catalog} loadModel={(c, category, model) => void loadModel(c, category, model)} onAdd={addSet} onClose={() => setAdding(false)} />}
      {outAsk && <OutOrders lines={outAsk.lines} onClose={() => setOutAsk(null)} onConfirm={(c) => {
        const byRow = new Map([...c].map(([line, choice]) => [outAsk.uids[line - 1], choice]));
        setOutAsk(null);
        void handleSubmitAll(byRow);
      }} />}

      {/* ---------- History ---------- */}
      {!phone && <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <CardTitle className="flex items-center gap-2">
              <History className="h-4 w-4" /> Adjustment History
            </CardTitle>
            {dateFields}
            <span className="text-xs text-[#6B7280]">{!historyResp ? "" : range ? `${history.length} entries` : `Last ${history.length} entries`}</span>
          </div>
        </CardHeader>
        <CardContent>
          {!historyResp && historyLoading ? (
            <p className="text-sm text-[#9CA3AF] py-8 text-center">Loading history…</p>
          ) : !historyResp && historyError ? (
            <p role="alert" className="text-sm text-[#9A3A2D] py-8 text-center">
              Could not load the history. {historyError}{" "}
              <button type="button" className="underline" onClick={refreshHistory}>Try again</button>
            </p>
          ) : history.length === 0 ? (
            <p className="text-sm text-[#9CA3AF] py-8 text-center">{range ? "No adjustments in these dates." : "No adjustments yet."}</p>
          ) : (
            <div
              ref={historyScrollRef}
              className="overflow-auto"
              style={{ maxHeight: "calc(100vh - 320px)" }}
            >
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-white">
                  <tr className="border-b border-[#E2DDD8] text-left text-xs uppercase text-[#6B7280]">
                    <th className="py-2 px-2">Date</th>
                    <th className="py-2 px-2">Type</th>
                    <th className="py-2 px-2">Item</th>
                    <th className="py-2 px-2">Order</th>
                    <th className="py-2 px-2 text-right">Δ</th>
                    <th className="py-2 px-2 text-right">Cost Impact</th>
                    <th className="py-2 px-2">Reason</th>
                    <th className="py-2 px-2">By</th>
                    <th className="py-2 px-2">Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const vItems = historyRowVirtualizer.getVirtualItems();
                    const padTop = vItems.length > 0 ? vItems[0].start : 0;
                    const padBottom =
                      vItems.length > 0
                        ? historyRowVirtualizer.getTotalSize() -
                          vItems[vItems.length - 1].end
                        : 0;
                    return (
                      <>
                        {padTop > 0 && (
                          <tr aria-hidden="true">
                            <td colSpan={9} style={{ height: padTop, padding: 0, border: 0 }} />
                          </tr>
                        )}
                        {vItems.map((vi) => {
                          const row = history[vi.index];
                          if (!row) return null;
                          return (
                    <tr key={row.id} data-index={vi.index} ref={historyRowVirtualizer.measureElement} className="border-b border-[#F0ECE9] hover:bg-[#FAF9F7]">
                      <td className="py-2 px-2 whitespace-nowrap text-xs">
                        {dateLabel(row.adjustedAt)}
                      </td>
                      <td className="py-2 px-2">
                        <Badge>{row.type}</Badge>
                      </td>
                      <td className="py-2 px-2">
                        <div className="font-mono text-xs font-medium text-[#1F1D1B]">
                          {row.itemCode}
                        </div>
                        <div className="text-xs text-[#9CA3AF]">{row.itemName}</div>
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap text-xs">
                        {wentToLines(row.wentTo).map((w) => (
                          <div key={w.key}>
                            {w.salesOrderId
                              ? <Link to={`/sales/${w.salesOrderId}`} className="font-semibold text-[#6B5C32] underline decoration-dotted">{w.text}</Link>
                              : <span className="text-[#374151]">{w.text}</span>}
                            {w.at && <span className="ml-1.5 text-[#9CA3AF]">{dateLabel(w.at)}</span>}
                          </div>
                        ))}
                        {!row.wentTo && <span className="text-[#9CA3AF]">—</span>}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-mono ${
                          row.direction === "IN" ? "text-[#4F7C3A]" : "text-[#9A3A2D]"
                        }`}
                      >
                        {row.direction === "IN" ? "+" : ""}
                        {row.qtyDelta}
                      </td>
                      <td
                        className={`py-2 px-2 text-right amount ${
                          row.direction === "IN" ? "text-[#4F7C3A]" : "text-[#9A3A2D]"
                        }`}
                      >
                        {row.direction === "IN" ? "+" : "−"}
                        {formatCurrency(row.totalCostSen)}
                      </td>
                      <td className="py-2 px-2">
                        <Badge>
                          {REASON_OPTIONS.find((r) => r.value === row.reason)?.label ??
                            row.reason}
                        </Badge>
                      </td>
                      <td className="py-2 px-2 text-xs text-[#6B7280]">
                        {row.adjustedByName || "—"}
                      </td>
                      <td className="py-2 px-2 text-xs text-[#6B7280]">{row.notes || "—"}</td>
                    </tr>
                          );
                        })}
                        {padBottom > 0 && (
                          <tr aria-hidden="true">
                            <td colSpan={9} style={{ height: padBottom, padding: 0, border: 0 }} />
                          </tr>
                        )}
                      </>
                    );
                  })()}
                </tbody>
              </table>
            </div>
          )}
          <ShowOlder list={older} />
        </CardContent>
      </Card>}
    </div>
  );
}
