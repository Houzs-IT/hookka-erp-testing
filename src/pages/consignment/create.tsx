import { useState, useEffect, Suspense, useMemo } from "react";
import { useToast } from "@/components/ui/toast";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/ui/money-input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Badge } from "@/components/ui/badge";
import { formatCurrency, todayYmdMY } from "@/lib/utils";
import { calculateUnitPrice, calculateLineTotalWithDiscount } from "@/lib/pricing";
import {
  hasMixedSofaBedframe,
  SO_MIXED_CATEGORY_ERROR,
  findInvalidSofaQty,
  formatSofaQtyError,
} from "@/lib/so-category";
import { ArrowLeft, Plus, Trash2, Save, ChevronDown, ChevronUp, Check, AlertTriangle, X } from "lucide-react";
import { DiscountInput } from "@/components/ui/discount-input";
import type { Customer, Product, FabricItem } from "@/types";
import {
  divanHeightOptions,
  legHeightOptions,
  specialOrderOptions,
  gapHeightOptions,
  SEAT_HEIGHT_OPTIONS,
} from "@/lib/pricing-options";
import { calcSpecialsSurchargeSen, specialNameForCode, HB_DIVAN_TOP_COMBO_DISCOUNT_SEN } from "@/lib/special-order-surcharge";
import { fetchVariantsConfig, getVariantsConfigSync } from "@/lib/kv-config";
import { mergeVariantsConfig } from "@/lib/variants-config-merge";
import { tieredLineBasePriceSen } from "@/lib/order-line-tier-price";
import { useCachedJson, invalidateCachePrefix } from "@/lib/cached-fetch";
import { useNavGuard } from "@/lib/use-nav-guard";
import { useFormDraft, clearFormDraft } from "@/lib/use-form-draft";
import { useIdempotencyKey } from "@/lib/idempotency-key";
import { LINE_GRID_PROPS } from "@/lib/line-grid-nav";
import { humanizeError } from "@/lib/humanize-error";

// fabric_trackings tier columns + the customer price row the CO screen reads.
type FabricTierRow = {
  id: string;
  fabricCode: string;
  priceTier?: "PRICE_1" | "PRICE_2" | "PRICE_3" | null;
  sofaPriceTier?: "PRICE_1" | "PRICE_2" | "PRICE_3" | null;
  bedframePriceTier?: "PRICE_1" | "PRICE_2" | "PRICE_3" | null;
};
type CustomerPriceRow = {
  productId: string;
  basePriceSen: number | null;
  price1Sen: number | null;
  seatHeightPrices: { height: string; priceSen: number; tier?: "PRICE_1" | "PRICE_2" | "PRICE_3" }[] | null;
};

type SeatHeightTier = { height: string; priceSen: number };

// Maintenance config (kv_config 'variants-config') values are either bare
// strings (e.g. '4"') or { value, priceSen } pairs. Each consumer narrows
// the union further.
type MaintenanceConfigValue = string | { value: string; priceSen: number };

type SofaModule = {
  productId: string;
  productCode: string;
  productName: string;
  sizeCode: string;
  sizeLabel: string;
  quantity: number;
  basePriceSen: number;
};

type CustomSpecial = { description: string; surchargeSen: number };

type LineItem = {
  // Client-only stable id for React keys. Stripped before POST. Sprint 7.
  _uid: string;
  productId: string;
  productCode: string;
  productName: string;
  itemCategory: string;
  baseModel: string;
  sizeCode: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  basePriceSen: number;
  seatHeight: string; // For sofas: '24"', '28"', '30"', '32"', '35"'
  selectedModules: SofaModule[]; // For sofa: multi-select modules
  gapInches: number | null;
  divanHeightInches: number | null;
  divanPriceSen: number;
  legHeightInches: number | null;
  legPriceSen: number;
  totalHeightPriceSen: number; // surcharge from total height config
  specialOrders: string[]; // array of codes
  specialOrderPriceSen: number;
  specialOrder: string; // comma-joined text for submission
  customSpecials: CustomSpecial[]; // free-text per-line specials (HK-0123)
  notes: string;
  // Per-line discount (migration 0179). In sen; 0 = no discount.
  discountSen: number;
  // Price hints cached on the line so seat-height / fabric pickers can resolve
  // the correct tier without re-fetching. Populated from the customer-aware
  // price endpoint when a customer is selected; otherwise falls back to the
  // global product record.
  price1Sen: number | null;
  seatHeightPrices: SeatHeightTier[];
};

// Factory for new lines — gives each row a fresh `_uid` so React keys are
// stable across add / remove / reorder.
const makeEmptyLine = (): LineItem => ({
  _uid: crypto.randomUUID(),
  productId: "", productCode: "", productName: "", itemCategory: "", baseModel: "",
  sizeCode: "", sizeLabel: "", fabricCode: "",
  quantity: 1, basePriceSen: 0, seatHeight: "", selectedModules: [],
  gapInches: null, divanHeightInches: null, divanPriceSen: 0,
  legHeightInches: null, legPriceSen: 0, totalHeightPriceSen: 0,
  specialOrders: [], specialOrderPriceSen: 0, specialOrder: "", customSpecials: [], notes: "",
  discountSen: 0,
  price1Sen: null, seatHeightPrices: [],
});

// EMPTY_LINE is retained for spread-merging into existing rows. Callers that
// produce a *new* row should override `_uid` (or use makeEmptyLine()).
const EMPTY_LINE: LineItem = makeEmptyLine();

/** Extract FT portion from sizeLabel, e.g. "Queen 5FT" → "5FT", "Super King 200x200CM" → "200x200CM" */
function extractSizeSuffix(sizeLabel: string): string {
  const m = sizeLabel.match(/(\d[\d.x]*(?:FT|CM))/i);
  return m ? m[1] : sizeLabel;
}

/** Generate WIP items for a bedframe line item */
function generateBedframeWIPs(item: LineItem): { code: string; type: string; qty: number }[] {
  if (!item.baseModel || !item.sizeCode) return [];
  const totalHeight = (item.gapInches || 0) + (item.divanHeightInches || 0) + (item.legHeightInches || 0);
  const sizeSuffix = extractSizeSuffix(item.sizeLabel);
  const wips: { code: string; type: string; qty: number }[] = [];

  // 1x HB WIP: {baseModel}({sizeCode})-HB{totalHeight}"
  if (totalHeight > 0) {
    wips.push({
      code: `${item.baseModel}(${item.sizeCode})-HB${totalHeight}"`,
      type: "HB",
      qty: 1,
    });
  }

  // 2x Divan WIP: {divanHeight}" Divan-{sizeFT}
  if (item.divanHeightInches && item.divanHeightInches > 0) {
    wips.push({
      code: `${item.divanHeightInches}" Divan-${sizeSuffix}`,
      type: "DIVAN",
      qty: 2,
    });
  }

  return wips;
}

/** Generate WIP items for a sofa line item */
function generateSofaWIPs(item: LineItem): { code: string; type: string; qty: number }[] {
  if (!item.baseModel || !item.seatHeight) return [];
  const heightNum = item.seatHeight.replace('"', '');
  const wips: { code: string; type: string; qty: number }[] = [];
  // Base WIP: {code}-{seatHeight}-BASE
  wips.push({ code: `${item.productCode}-${heightNum}-BASE`, type: "BASE", qty: 1 });
  // Cushion WIP: {baseModel}-{seatHeight}-CUSHION
  wips.push({ code: `${item.baseModel}-${heightNum}-CUSHION`, type: "CUSHION", qty: 1 });
  // Arm WIP only if module has arm (sizeCode contains "A")
  if (item.sizeCode.includes("A")) {
    wips.push({ code: `${item.productCode}-${heightNum}-ARM`, type: "ARM", qty: 1 });
  }
  return wips;
}

/** Parse inches from a height string like '14"', '10.5"', or 'No Leg'.
 * Accepts decimals so a Maintenance-config value like 15.5" round-trips
 * through the dropdown without truncation. */
function parseInches(h: string): number | null {
  const m = h.match(/^(\d+(?:\.\d+)?)"/);
  return m ? parseFloat(m[1]) : null;
}

export default function CreateConsignmentOrderPageWrapper() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center h-64 text-[#9CA3AF]">Loading...</div>}>
      <CreateConsignmentOrderPage />
    </Suspense>
  );
}

function CreateConsignmentOrderPage() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { data: customersResp } = useCachedJson<{ data?: Customer[] }>("/api/customers");
  const { data: productsResp } = useCachedJson<{ data?: Product[] }>("/api/products");
  // Fabric picker now reads from /api/fabric-tracking (sourced from
  // raw_materials, the inventory source of truth) — the legacy /api/fabrics
  // table has stale leading-zero duplicates (M2402-04 vs M2402-4) which let
  // operators pick fabrics that don't actually exist in inventory, leaving
  // POs with orphan fabricCodes. We map the tracking shape back to the
  // legacy FabricItem at the boundary so downstream picker logic is
  // unchanged.
  const { data: fabricsTrackingForPickerResp } = useCachedJson<{ data?: { id: string; fabricCode: string; fabricDescription?: string; fabricCategory?: string }[] }>("/api/fabric-tracking");
  const { data: fabricTrackingsResp } = useCachedJson<{ data?: FabricTierRow[] }>("/api/fabric-tracking");
  const customers: Customer[] = useMemo(() => customersResp?.data || [], [customersResp]);
  const products: Product[] = useMemo(() => productsResp?.data || [], [productsResp]);
  const fabrics: FabricItem[] = useMemo(
    () => (fabricsTrackingForPickerResp?.data || []).map(t => ({
      id: t.id,
      code: t.fabricCode,
      name: t.fabricDescription || "",
      category: t.fabricCategory || "",
      priceSen: 0,
      sohMeters: 0,
      reorderLevel: 0,
    })),
    [fabricsTrackingForPickerResp],
  );
  const fabricTrackings: FabricTierRow[] = useMemo(() => fabricTrackingsResp?.data || [], [fabricTrackingsResp]);
  const [saving, setSaving] = useState(false);
  const [isClone, setIsClone] = useState(false);
  const [pendingStatus, setPendingStatus] = useState<"DRAFT" | "CONFIRMED">("DRAFT");
  // BOM-incomplete error modal — shown when /confirm returns 422. coId is set
  // so the "Open CO as Draft" button can navigate to the newly-created SO.
  const [bomError, setBomError] = useState<{
    open: boolean;
    incompleteProducts: Array<{ productCode: string; productName: string; reason: string }>;
    coId: string | null;
  }>({ open: false, incompleteProducts: [], coId: null });
  const [maintenanceConfig, setMaintenanceConfig] = useState<Record<string, MaintenanceConfigValue[]> | null>(null);

  const [customerId, setCustomerId] = useState("");

  // Customer price list (BUG-2026-11-30-641) — the CO save bills the
  // customer's own price, so the screen seeds from it too, exactly like
  // sales/create.tsx; the master product is only the fallback.
  const { data: customerProductsResp } = useCachedJson<{ data?: CustomerPriceRow[] }>(
    customerId ? `/api/customer-products?customerId=${encodeURIComponent(customerId)}` : null,
  );
  const customerPriceByProduct = useMemo(
    () => new Map((customerProductsResp?.data ?? []).map((cp) => [cp.productId, cp])),
    [customerProductsResp],
  );
  // Tier-aware base for a line — the same rule the CO POST bills with
  // (fabric tier -> seat cell / bedframe Price 1/2/3; never the cost price).
  const tierBaseFor = (productId: string, fabricCode: string, seatHeight: string): number | null => {
    const prod = products.find((p) => p.id === productId);
    if (!prod) return null;
    return tieredLineBasePriceSen({
      category: prod.category,
      fabric: fabricTrackings.find((ft) => ft.fabricCode === fabricCode) ?? null,
      seatHeight,
      customer: customerPriceByProduct.get(prod.id) ?? null,
      master: prod,
    });
  };
  const [deliveryHubId, setDeliveryHubId] = useState("");
  const [customerCOId, setCustomerCOId] = useState("");
  const [reference, setReference] = useState("");
  const [companyCODate, setCompanyCODate] = useState(todayYmdMY());
  const [customerDeliveryDate, setCustomerDeliveryDate] = useState("");
  const [hookkaExpectedDD, setHookkaExpectedDD] = useState("");
  const [notes, setNotes] = useState("");
  const [items, setItems] = useState<LineItem[]>([makeEmptyLine()]);

  // Mark this tab as dirty (un-evictable from the 10-tab cap) the moment
  // the user has touched the form. Heuristic: any of the header fields
  // populated, or any line item with a product picked. Saving (which then
  // navigates away to the detail page) unmounts this component and the
  // useActiveTabDirty hook's cleanup automatically clears the flag.
  const isDirty = !saving && (
    !!customerId || !!customerCOId || !!reference ||
    !!customerDeliveryDate || !!hookkaExpectedDD || !!notes ||
    items.some((it) => !!it.productId)
  );
  // In-app leave asks too (review pass 2 H3-1 / C2-2); post-save redirects call allowNext().
  const navGuard = useNavGuard(isDirty, "This consignment order is not saved. Leave without saving?");
  // One key per save attempt, held across a lost response so a retry replays the
  // same CO create (the /confirm route does not check its key yet).
  const coIdem = useIdempotencyKey();

  // Form draft — auto-save the in-progress form to localStorage every 500ms
  // (debounced inside the hook). If the user navigates away mid-edit and
  // comes back, we offer to restore. The clone branch (?clone=…) seeds the
  // form from the source SO directly, so we don't want a stale draft to
  // overwrite that — keep the draft key bound to the clone source so each
  // "new from X" thread has its own draft slot.
  const draftKey = `co-create:${searchParams.get("clone") ?? "blank"}`;
  type DraftShape = {
    customerId: string;
    deliveryHubId: string;
    customerCOId: string;
    reference: string;
    companyCODate: string;
    customerDeliveryDate: string;
    hookkaExpectedDD: string;
    notes: string;
    items: LineItem[];
  };
  const draftCurrent: DraftShape = useMemo(() => ({
    customerId,
    deliveryHubId,
    customerCOId,
    reference,
    companyCODate,
    customerDeliveryDate,
    hookkaExpectedDD,
    notes,
    items,
  }), [
    customerId, deliveryHubId, customerCOId, reference,
    companyCODate, customerDeliveryDate, hookkaExpectedDD, notes, items,
  ]);
  const restoredDraft = useFormDraft<DraftShape>(draftKey, draftCurrent);
  const [draftBannerDismissed, setDraftBannerDismissed] = useState(false);
  // The banner is offered only if (a) there is an actual draft, (b) the
  // current form is still empty (so we don't surprise-overwrite a clone
  // seed), and (c) the user hasn't already chosen restore-or-discard.
  const draftBannerVisible =
    !!restoredDraft &&
    !draftBannerDismissed &&
    !customerId && !customerCOId && !reference &&
    !notes && items.every((it) => !it.productId);
  const restoreDraft = () => {
    if (!restoredDraft) return;
    setCustomerId(restoredDraft.customerId);
    setDeliveryHubId(restoredDraft.deliveryHubId);
    setCustomerCOId(restoredDraft.customerCOId);
    setReference(restoredDraft.reference);
    setCompanyCODate(restoredDraft.companyCODate);
    setCustomerDeliveryDate(restoredDraft.customerDeliveryDate);
    setHookkaExpectedDD(restoredDraft.hookkaExpectedDD);
    setNotes(restoredDraft.notes);
    // Old drafts won't have `_uid` — backfill on restore.
    setItems(restoredDraft.items.map((it) => (it._uid ? it : { ...it, _uid: crypto.randomUUID() })));
    setDraftBannerDismissed(true);
  };
  const discardDraft = () => {
    clearFormDraft(draftKey);
    setDraftBannerDismissed(true);
  };
  // Note: draft cleanup happens INSIDE handleSubmit on success. We don't
  // tie it to unmount because Cancel also unmounts and we want Cancel to
  // preserve the draft so the user can come back to it.

  useEffect(() => {
    // Variants now live in D1 under kv_config('variants-config'). Hydrate from
    // the shared cache first (instant if any other page already fetched it)
    // and fall back to factory defaults until the D1 round-trip resolves.
    const FACTORY_DEFAULTS: Record<string, unknown[]> = {
      divanHeights: [
        { value: '8"', priceSen: 0 }, { value: '10"', priceSen: 5000 },
        { value: '12"', priceSen: 10000 }, { value: '14"', priceSen: 18000 },
      ],
      totalHeights: [
        { value: '22"', priceSen: 0 }, { value: '24"', priceSen: 5000 },
        { value: '26"', priceSen: 10000 }, { value: '28"', priceSen: 15000 },
      ],
      gaps: ['4"', '5"', '6"', '7"', '8"', '9"', '10"'],
      legHeights: [
        { value: "No Leg", priceSen: 0 }, { value: '1"', priceSen: 0 },
        { value: '2"', priceSen: 0 }, { value: '4"', priceSen: 0 },
        { value: '6"', priceSen: 0 }, { value: '7"', priceSen: 16000 },
      ],
      specials: [
        { value: "HB Fully Cover", priceSen: 5000 },
        { value: "Divan Top Fully Cover", priceSen: 5000 },
        { value: "Divan Full Cover", priceSen: 8000 },
        { value: "Left Drawer", priceSen: 15000 },
        { value: "Right Drawer", priceSen: 15000 },
        { value: "Front Drawer", priceSen: 12000 },
        { value: "HB Straight", priceSen: 0 },
        { value: "Divan Top(W)", priceSen: 0 },
        { value: "1 Piece Divan", priceSen: 25000 },
        { value: "Divan Curve", priceSen: 5000 },
        { value: "No Side Panel", priceSen: 4000 },
        { value: "Headboard Only", priceSen: 0 },
      ],
      sofaSizes: ['24"', '28"', '30"', '32"', '35"'],
      sofaLegHeights: [
        { value: "No Leg", priceSen: 0 },
        { value: '4"', priceSen: 0 },
        { value: '6"', priceSen: 0 },
      ],
      sofaSpecials: [
        { value: "Nylon Fabric", priceSen: 0 },
        { value: "5537 Backrest", priceSen: 0 },
        { value: "Separate Backrest Packing", priceSen: 0 },
      ],
    };

    const applyCfg = (cfg: Record<string, unknown> | null) => {
      if (cfg && Object.keys(cfg).length > 0) {
        setMaintenanceConfig(cfg as Record<string, MaintenanceConfigValue[]>);
      } else {
        setMaintenanceConfig(FACTORY_DEFAULTS as Record<string, MaintenanceConfigValue[]>);
      }
    };

    // Customer's own Maintenance config merged over master — same rule as
    // sales/create.tsx (BUG-2026-11-30-642; was master only).
    let cancelled = false;
    if (!customerId) {
      applyCfg(getVariantsConfigSync() as Record<string, unknown> | null);
      void fetchVariantsConfig().then((cfg) => {
        if (!cancelled) applyCfg(cfg as Record<string, unknown> | null);
      });
      return () => { cancelled = true; };
    }
    const readKv = (key: string) =>
      fetch(`/api/kv-config/${encodeURIComponent(key)}`)
        .then((r) => r.json() as Promise<{ success?: boolean; data?: unknown }>)
        .then((j) => (j?.success ? (j.data as Record<string, unknown> | null) : null))
        .catch(() => null);
    void Promise.all([readKv("variants-config"), readKv(`variants-config:${customerId}`)]).then(
      ([master, customer]) => {
        if (!cancelled) applyCfg(mergeVariantsConfig(master, customer));
      },
    );
    return () => { cancelled = true; };
  }, [customerId]);

  // Load clone data from localStorage if navigated from Clone button.
  /* eslint-disable react-hooks/set-state-in-effect -- one-shot hydrate from localStorage clone payload on mount */
  useEffect(() => {
    if (searchParams.get("clone") === "1") {
      try {
        const raw = localStorage.getItem("co-clone-data");
        if (raw) {
          const data = JSON.parse(raw);
          setIsClone(true);
          setCustomerId(data.customerId || "");
          setCustomerCOId(data.customerCOId || "");
          setReference(data.reference || "");
          setCompanyCODate(data.companyCODate || todayYmdMY());
          setCustomerDeliveryDate(data.customerDeliveryDate || "");
          setHookkaExpectedDD(data.hookkaExpectedDD || "");
          setNotes(data.notes || "");
          if (data.items && data.items.length > 0) {
            // Migrate old single specialOrder string to specialOrders array.
            // Always assign a fresh `_uid` per cloned line.
            const migrated = data.items.map((it: LineItem) => ({
              ...EMPTY_LINE,
              ...it,
              _uid: crypto.randomUUID(),
              seatHeight: it.seatHeight || "",
              specialOrders: it.specialOrders || (it.specialOrder ? it.specialOrder.split(/[;,]/).map((s: string) => s.trim()).filter((s: string) => s && !/^OTHER\s*:/i.test(s)) : []),
              customSpecials: Array.isArray(it.customSpecials) ? it.customSpecials : [],
            }));
            setItems(migrated);
          }
          localStorage.removeItem("co-clone-data");
        }
      } catch {
        // ignore parse errors
      }
    }
  }, [searchParams]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const addItem = () => setItems([...items, makeEmptyLine()]);

  /** For sofa: replace the template line at `idx` with N line items (one per selected module productId) */
  const addSofaModules = (idx: number, moduleProductIds: string[]) => {
    if (moduleProductIds.length === 0) return;
    const template = items[idx];
    const newLines: LineItem[] = moduleProductIds.map(pid => {
      const prod = products.find(p => p.id === pid);
      if (!prod) return null;
      const isSofa = prod.category === "SOFA";
      // Customer price first, tier-aware; selling never falls back to cost
      // (BUG-2026-11-30-641/648).
      const priceSen = tierBaseFor(prod.id, template.fabricCode, template.seatHeight) ?? 0;
      return {
        ...EMPTY_LINE,
        _uid: crypto.randomUUID(),
        productId: prod.id,
        productCode: prod.code,
        productName: prod.name,
        itemCategory: prod.category,
        baseModel: prod.baseModel,
        sizeCode: prod.sizeCode,
        sizeLabel: prod.sizeLabel,
        basePriceSen: priceSen,
        seatHeight: template.seatHeight,
        fabricCode: template.fabricCode,
        quantity: 1,
        legHeightInches: isSofa ? template.legHeightInches : null,
        legPriceSen: isSofa ? template.legPriceSen : 0,
      } as LineItem;
    }).filter(Boolean) as LineItem[];
    if (newLines.length === 0) return;
    // Replace the template line at idx with the new lines
    setItems(prev => [...prev.slice(0, idx), ...newLines, ...prev.slice(idx + 1)]);
  };

  const removeItem = (idx: number) => {
    if (items.length <= 1) return;
    setItems(items.filter((_, i) => i !== idx));
  };

  // Lookup total height surcharge from maintenance config
  function calcTotalHeightSurcharge(totalInches: number): number {
    if (totalInches <= 0 || !maintenanceConfig?.totalHeights) return 0;
    const label = `${totalInches}"`;
    const entry = maintenanceConfig.totalHeights.find(
      (e: { value: string; priceSen: number } | string) =>
        typeof e === "object" && e.value === label
    );
    return entry && typeof entry === "object" ? entry.priceSen : 0;
  }

  const updateItem = (idx: number, updates: Partial<LineItem>) => {
    setItems(prev => prev.map((item, i) => {
      if (i !== idx) return item;
      const merged = { ...item, ...updates };
      // Recalculate total height surcharge whenever gap/divan/leg changes
      if ("gapInches" in updates || "divanHeightInches" in updates || "legHeightInches" in updates) {
        const th = (merged.gapInches || 0) + (merged.divanHeightInches || 0) + (merged.legHeightInches || 0);
        merged.totalHeightPriceSen = calcTotalHeightSurcharge(th);
      }
      return merged;
    }));
  };

  // Propagate shared sofa variants (fabric / seat size / leg) from one line
  // to all OTHER sofa lines that share the same baseModel. This lets the
  // user fill the first module once and have the rest follow automatically
  // instead of re-entering the same variant on every module line.
  const propagateSofaVariant = (idx: number, updates: Partial<LineItem>) => {
    setItems(prev => {
      const source = prev[idx];
      if (!source || source.itemCategory !== "SOFA" || !source.baseModel) return prev;
      // Cascade only when the edit lands on the FIRST sofa line of this
      // baseModel — that line seeds defaults for the sibling modules.
      // Edits on any later sibling stay local so the user can override
      // fabric / seat / leg / special orders per-module without the
      // change bleeding back into Line 1 and re-cascading out again.
      // (Rule: defaults follow first item, per-line overrides stay local.)
      const firstSofaIdx = prev.findIndex(
        (it) => it.itemCategory === "SOFA" && it.baseModel === source.baseModel,
      );
      if (idx !== firstSofaIdx) {
        return prev.map((item, i) => (i === idx ? { ...item, ...updates } : item));
      }
      return prev.map((item, i) => {
        if (i === idx) return { ...item, ...updates };
        if (item.itemCategory !== "SOFA" || item.baseModel !== source.baseModel) return item;
        // For seat height: re-resolve the other line's basePrice from its
        // own cached seatHeightPrices (customer-specific when available,
        // global product otherwise). Prices can differ by module.
        // Seat height / fabric: re-resolve THIS line's own tier price
        // (modules differ in price; never copy line 1's base).
        if ("seatHeight" in updates || "fabricCode" in updates) {
          const next = tierBaseFor(
            item.productId,
            (updates.fabricCode ?? item.fabricCode) as string,
            (updates.seatHeight ?? item.seatHeight) as string,
          );
          return { ...item, ...updates, basePriceSen: next ?? item.basePriceSen };
        }
        return { ...item, ...updates };
      });
    });
  };

  const selectProduct = (idx: number, productId: string) => {
    const prod = products.find(p => p.id === productId);
    if (!prod) return;
    const isSofa = prod.category === "SOFA";
    updateItem(idx, {
      productId: prod.id,
      productCode: prod.code,
      productName: prod.name,
      itemCategory: prod.category,
      baseModel: prod.baseModel,
      sizeCode: prod.sizeCode,
      sizeLabel: prod.sizeLabel,
      // Bedframe: fabric decides Price 1/2/3 — seed now only if a fabric is
      // already on the line. Sofa: the seat size decides.
      basePriceSen:
        !isSofa && items[idx].fabricCode
          ? (tierBaseFor(prod.id, items[idx].fabricCode, "") ?? 0)
          : 0,
      // Customer price first, master as fallback (BUG-2026-11-30-641).
      price1Sen: customerPriceByProduct.get(prod.id)?.price1Sen ?? prod.price1Sen ?? null,
      seatHeightPrices:
        (customerPriceByProduct.get(prod.id)?.seatHeightPrices?.length
          ? customerPriceByProduct.get(prod.id)?.seatHeightPrices
          : prod.seatHeightPrices) ?? [],
      // Reset category-specific fields
      seatHeight: "",
      gapInches: isSofa ? null : items[idx].gapInches,
      divanHeightInches: isSofa ? null : items[idx].divanHeightInches,
      divanPriceSen: isSofa ? 0 : items[idx].divanPriceSen,
      legHeightInches: isSofa ? null : items[idx].legHeightInches,
      legPriceSen: isSofa ? 0 : items[idx].legPriceSen,
    });
  };

  // Picker writes only fabricCode — see comment in sales/create.tsx selectFabric.
  // fabricId is a UI-only artifact deprecated 2026-05-09.
  const selectFabric = (idx: number, fabricCode: string) => {
    const fab = fabrics.find(f => f.code === fabricCode);
    if (!fab) return;
    const item = items[idx];

    if (item?.itemCategory === "SOFA") {
      // Tier-aware: the fabric's sofa tier picks the seat cell.
      const next = item.seatHeight ? tierBaseFor(item.productId, fab.code, item.seatHeight) : null;
      propagateSofaVariant(idx, { fabricCode: fab.code, ...(next ? { basePriceSen: next } : {}) });
    } else if (item?.itemCategory === "BEDFRAME" && item.productId) {
      // Bedframe tier (split bedframePriceTier column, then legacy) -> Price
      // 1/2/3 from the customer price, else master (BUG-2026-11-30-641/644).
      const next = tierBaseFor(item.productId, fab.code, "");
      updateItem(idx, { fabricCode: fab.code, basePriceSen: next ?? item.basePriceSen });
    } else {
      updateItem(idx, { fabricCode: fab.code });
    }
  };

  const selectGap = (idx: number, value: string) => {
    const inches = value ? parseInches(value) : null;
    updateItem(idx, { gapInches: inches });
  };

  const selectDivan = (idx: number, value: string) => {
    if (!value) {
      updateItem(idx, { divanHeightInches: null, divanPriceSen: 0 });
      return;
    }
    const opt = divanHeightOptions.find(o => o.height === value);
    if (opt) {
      // Use maintenance config surcharge if available
      let surcharge = opt.surcharge;
      if (maintenanceConfig?.divanHeights) {
        const cfgEntry = maintenanceConfig.divanHeights.find((e: {value:string; priceSen:number} | string) =>
          typeof e === "object" && e.value === value
        );
        if (cfgEntry && typeof cfgEntry === "object") surcharge = cfgEntry.priceSen;
      }
      updateItem(idx, {
        divanHeightInches: parseInches(opt.height),
        divanPriceSen: surcharge,
      });
    }
  };

  const selectLeg = (idx: number, value: string) => {
    const item = items[idx];
    const isSofa = item?.itemCategory === "SOFA";
    const apply = (u: Partial<LineItem>) =>
      isSofa ? propagateSofaVariant(idx, u) : updateItem(idx, u);
    if (!value) {
      apply({ legHeightInches: null, legPriceSen: 0 });
      return;
    }
    const opt = legHeightOptions.find(o => o.height === value);
    if (opt) {
      // Use maintenance config surcharge — sofa uses sofaLegHeights, bedframe uses legHeights
      let surcharge = opt.surcharge;
      const cfgKey = isSofa ? "sofaLegHeights" : "legHeights";
      if (maintenanceConfig?.[cfgKey]) {
        const cfgEntry = maintenanceConfig[cfgKey].find((e: {value:string; priceSen:number} | string) =>
          typeof e === "object" && e.value === value
        );
        if (cfgEntry && typeof cfgEntry === "object") surcharge = cfgEntry.priceSen;
      }
      apply({
        legHeightInches: parseInches(opt.height),
        legPriceSen: surcharge,
      });
    }
  };

  const selectSeatHeight = (idx: number, value: string) => {
    const item = items[idx];
    // Read from the line's cached seatHeightPrices (populated by selectProduct
    // or customer-change re-fetch). Falls back to the global product record
    // only if no cached tiers are present.
    const cachedTiers = item.seatHeightPrices;
    const prod = products.find(p => p.id === item.productId);
    const tiers = (cachedTiers && cachedTiers.length > 0)
      ? cachedTiers
      : prod?.seatHeightPrices;
    if (!value) {
      // propagateSofaVariant handles the basePrice reset on other lines via
      // its per-line seatHeightPrices lookup (here `undefined tier`).
      propagateSofaVariant(idx, { seatHeight: "", basePriceSen: 0 });
      return;
    }
    if (!tiers) {
      // No seat-price matrix on this product (e.g. a new model nobody has
      // priced yet) — keep the operator's pick and leave Base Price manual.
      // Discarding the pick here made such orders impossible to save
      // (BUG-2026-07-27-001); the backend allows RM0 lines by owner ruling.
      const sizeCode = value.replace(/"/g, "").trim();
      propagateSofaVariant(idx, { seatHeight: value, sizeLabel: value, sizeCode });
      return;
    }
    // Tier-aware (BUG-2026-11-30-648).
    const seatPriceSen = tierBaseFor(item.productId, item.fabricCode, value);
    // For sofa items, the "Size" column downstream (SO detail / production
    // sheet) reads item.sizeLabel. The module code already lives in the
    // productCode (e.g. "5530-2A(LHF)") so "Size" should carry the seat
    // height — the variable variant — instead of the module. Propagate
    // the seat-height value into sizeLabel + sizeCode whenever it's
    // picked here so new rows are stored consistently; old rows keep
    // whatever was saved originally (data migration is a separate task).
    const sizeCode = value.replace(/"/g, "").trim();
    propagateSofaVariant(idx, {
      seatHeight: value,
      sizeLabel: value,
      sizeCode,
      basePriceSen: seatPriceSen || 0,
    });
  };

  const toggleSpecialOrder = (idx: number, code: string) => {
    const item = items[idx];
    const isSofa = item?.itemCategory === "SOFA";
    const current = item.specialOrders;
    const next = current.includes(code)
      ? current.filter(c => c !== code)
      : [...current, code];

    const patch = {
      specialOrders: next,
      specialOrder: buildSpecialOrderText(next, item.customSpecials, isSofa),
      specialOrderPriceSen: calcSpecialSurcharge(next, item.customSpecials, isSofa),
    };
    // Sofa sibling modules share the same special-order selection — per the
    // "variants cascade from first item" rule. Non-sofa lines edit in isolation.
    if (isSofa) {
      propagateSofaVariant(idx, patch);
    } else {
      updateItem(idx, patch);
    }
  };

  // Semicolon-separated canonical names from the config dropdown, then one
  // "OTHER: <desc>" token per free-text custom special (same as sales/create.tsx).
  const buildSpecialOrderText = (codes: string[], customs: CustomSpecial[], isSofa: boolean): string => {
    const cfgSpecials = maintenanceConfig?.[isSofa ? "sofaSpecials" : "specials"];
    return [
      ...codes.map(c => specialNameForCode(c, cfgSpecials) || c),
      ...customs.map(c => c.description.trim()).filter(Boolean).map(d => `OTHER: ${d}`),
    ].join("; ");
  };

  // Shared rule (BUG-2026-09-23): config-only options priced, owner's combo.
  const calcSpecialSurcharge = (codes: string[], customs: CustomSpecial[], isSofa: boolean): number =>
    calcSpecialsSurchargeSen(codes, maintenanceConfig?.[isSofa ? "sofaSpecials" : "specials"]) +
    customs.reduce((s, c) => s + (Number.isFinite(c.surchargeSen) && c.surchargeSen > 0 ? Math.round(c.surchargeSen) : 0), 0);

  const setCustomSpecials = (idx: number, customs: CustomSpecial[]) => {
    const item = items[idx];
    const isSofa = item?.itemCategory === "SOFA";
    const patch = {
      customSpecials: customs,
      specialOrder: buildSpecialOrderText(item.specialOrders, customs, isSofa),
      specialOrderPriceSen: calcSpecialSurcharge(item.specialOrders, customs, isSofa),
    };
    if (isSofa) {
      propagateSofaVariant(idx, patch);
    } else {
      updateItem(idx, patch);
    }
  };

  const getUnitPrice = (item: LineItem) =>
    calculateUnitPrice({
      basePriceSen: item.basePriceSen,
      divanPriceSen: item.divanPriceSen,
      legPriceSen: item.legPriceSen,
      totalHeightPriceSen: item.totalHeightPriceSen,
      specialOrderPriceSen: item.specialOrderPriceSen,
    });

  // Line total = (unit price × qty) − per-line discount, clamped ≥ 0.
  // The discount is an additional operator adjustment applied after all surcharges.
  const getLineTotal = (item: LineItem) =>
    calculateLineTotalWithDiscount(getUnitPrice(item), item.quantity, item.discountSen || 0);

  const getTotalHeight = (item: LineItem) => {
    const gap = item.gapInches || 0;
    const divan = item.divanHeightInches || 0;
    const leg = item.legHeightInches || 0;
    return gap + divan + leg;
  };

  const subtotal = items.reduce((sum, item) => sum + getLineTotal(item), 0);
  const totalQty = items.reduce((sum, item) => sum + item.quantity, 0);

  const handleSubmit = async (status: "DRAFT" | "CONFIRMED" = "DRAFT") => {
    if (!customerId) { toast.warning("Please select a customer"); return; }
    if (items.some(l => !l.productId)) { toast.warning("Please select a product for all line items"); return; }
    if (items.some(l => !l.fabricCode)) { toast.warning("Please select a fabric for all line items"); return; }
    // Sofa lines must have model + seat size chosen from dropdowns (no free text / blanks)
    if (items.some(l => l.itemCategory === "SOFA" && !l.baseModel)) {
      toast.warning("Please select a model for all sofa items"); return;
    }
    if (items.some(l => l.itemCategory === "SOFA" && !l.seatHeight)) {
      toast.warning("Please select a seat size for all sofa items"); return;
    }
    // Hard restriction: SOFA + BEDFRAME may NOT coexist on a single SO.
    // Server enforces this too — client check just gives instant feedback.
    if (hasMixedSofaBedframe(items)) {
      toast.error(SO_MIXED_CATEGORY_ERROR);
      return;
    }
    // Sofa qty>1 — must use 1 unit per line. Server enforces too (same
    // rule as sales orders since both flow through createProductionOrders-
    // ForOrder which has the same per-piece BOM requirement for SOFA).
    {
      const offending = findInvalidSofaQty(
        items.map((it, i) => ({
          itemCategory: it.itemCategory,
          quantity: it.quantity,
          productCode: it.productCode,
          lineNo: i + 1,
        })),
      );
      if (offending) {
        toast.error(formatSofaQtyError(offending));
        return;
      }
    }

    setPendingStatus(status);
    setSaving(true);
    // Guard against silent HTTP failures. A 401 (expired token) or 500
    // returns a body the JSON parse still accepts, so without checking
    // res.ok the "success" branch could fire on an error response and the
    // user would navigate to a detail page for a SO that was never created.
    try {
      // Include the picked delivery hub so the backend can resolve
      // customerState + hubName correctly. Without this the CO row landed
      // with null state, and earlier when the backend was joining on a
      // (non-existent) customers.state column the create would 500 with
      // "column 'state' does not exist". Bug fix 2026-04-28.
      const pickedHub = selectedCustomer?.deliveryHubs?.find(
        (h) => h.id === deliveryHubId,
      );
      // Strip the client-only `_uid` so the server contract is unchanged.
      const itemsForServer = items.map((it) => {
        const { _uid: _drop, ...rest } = it;
        void _drop;
        return rest;
      });
      await coIdem.withKey(async (idemKey) => {
        const res = await fetch("/api/consignment-orders", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey },
          body: JSON.stringify({
            customerId, customerCOId, reference,
            companyCODate, customerDeliveryDate, hookkaExpectedDD, notes,
            items: itemsForServer,
            status,
            hubId: deliveryHubId || null,
            hubName: pickedHub?.shortName ?? null,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { id?: string } };

        if (!res.ok || !data.success) {
          setSaving(false);
          toast.error(data.error || `Failed to create order — ${humanizeError({ status: res.status })}`);
          return res;
        }
        invalidateCachePrefix("/api/consignment-orders");
        invalidateCachePrefix("/api/production-orders");
        const newId = data.data?.id;

        // POST / always persists as DRAFT. If the user clicked "Create"
        // (CONFIRMED branch), immediately fire /confirm to run the BOM
        // guard + PO cascade. A 422 here leaves the SO as DRAFT on the
        // server — we surface the BOM-incomplete modal and keep the user
        // on the new SO's detail page.
        if (status === "CONFIRMED" && newId) {
          const confirmRes = await fetch(`/api/consignment-orders/${newId}/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": `${idemKey}-confirm` },
            body: JSON.stringify({ changedBy: "Admin" }),
          });
          const confirmData = (await confirmRes.json().catch(() => ({}))) as {
            success?: boolean;
            error?: string;
            details?: { incompleteProducts?: Array<{ productCode: string; productName: string; reason: string }> };
          };
          setSaving(false);
          if (confirmRes.status === 422 && confirmData.details?.incompleteProducts) {
            setBomError({ open: true, incompleteProducts: confirmData.details.incompleteProducts, coId: newId });
            return confirmRes;
          }
          if (!confirmRes.ok || !confirmData.success) {
            toast.error(confirmData.error || `Order created as DRAFT but confirm failed — ${humanizeError({ status: confirmRes.status })}`);
            navGuard.allowNext();
            navigate(`/consignment/${newId}`);
            return confirmRes;
          }
          invalidateCachePrefix("/api/consignment-orders");
          invalidateCachePrefix("/api/production-orders");
          // Successful confirm — wipe the draft so the next visit to /consignment/new
          // starts fresh. Failure paths (DRAFT-only saves, BOM-incomplete) keep
          // the draft alive in case the user wants to retry.
          clearFormDraft(draftKey);
          navGuard.allowNext();
          navigate(`/consignment/${newId}`);
          return confirmRes;
        }

        setSaving(false);
        if (newId) {
          // Saved as DRAFT — also clear the draft since the form is now
          // persisted server-side under a real SO id.
          clearFormDraft(draftKey);
          navGuard.allowNext();
          navigate(`/consignment/${newId}`);
        }
        return res;
      });
    } catch (e) {
      setSaving(false);
      toast.error(e instanceof Error ? e.message : "Network error — order not saved");
    }
  };

  const selectedCustomer = customers.find(c => c.id === customerId);

  return (
    <div className="space-y-6 max-md:space-y-4">
      {/* BOM Incomplete Modal — shown on 422 from /confirm after create. */}
      {bomError.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/40" onClick={() => setBomError({ open: false, incompleteProducts: [], coId: null })} />
          <div className="relative bg-white rounded-lg shadow-xl border border-[#E2DDD8] w-full max-w-lg mx-4 p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-[#9A3A2D]" />
                <h3 className="text-lg font-semibold text-[#1F1D1B]">Cannot Confirm — BOM Incomplete</h3>
              </div>
              <button onClick={() => setBomError({ open: false, incompleteProducts: [], coId: null })} className="text-[#9CA3AF] hover:text-[#374151]"><X className="h-5 w-5" /></button>
            </div>
            <p className="text-sm text-[#374151]">
              Cannot confirm — the following products have no BOM yet:
            </p>
            <ul className="space-y-1 text-sm bg-[#FBF3F1] border border-[#E8B2A1] rounded-md p-3 max-h-64 overflow-y-auto">
              {bomError.incompleteProducts.map((p) => (
                <li key={p.productCode} className="font-mono text-[#7A2E24]">
                  {p.productCode}: {p.productName}
                </li>
              ))}
            </ul>
            <p className="text-xs text-[#6B7280]">
              Please complete their BOM in Products &rarr; BOM first, then retry. The order has been saved as DRAFT.
            </p>
            <div className="flex justify-end gap-3">
              {bomError.incompleteProducts.length === 1 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const code = bomError.incompleteProducts[0].productCode;
                    navGuard.allowNext();
                    navigate(`/products/bom?sku=${encodeURIComponent(code)}`);
                  }}
                >
                  Open BOM for {bomError.incompleteProducts[0].productCode}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const coId = bomError.coId;
                  setBomError({ open: false, incompleteProducts: [], coId: null });
                  if (coId) { navGuard.allowNext(); navigate(`/consignment/${coId}`); }
                }}
              >
                Open CO as Draft
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Form-draft restore banner — appears once per session per draftKey
          when an unsaved draft is detected and the form is still empty. */}
      {draftBannerVisible && (
        <div className="rounded-md border border-[#A8CAD2] bg-[#E0EDF0] px-4 py-3 flex items-center justify-between text-sm">
          <div>
            <span className="font-medium text-[#3E6570]">Restore your draft?</span>
            <span className="ml-2 text-[#6B7280]">
              You started filling in this form earlier. Restore your in-progress entries?
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={discardDraft} className="text-[#6B7280]">
              Discard
            </Button>
            <Button variant="primary" size="sm" onClick={restoreDraft}>
              Restore
            </Button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-4 flex-wrap">
        <Button variant="ghost" size="icon" onClick={() => navigate("/consignment")}>
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <div className="flex-1">
          <h1 className="text-xl font-bold text-[#1F1D1B]">{isClone ? "Clone Consignment Order" : "New Consignment Order"}</h1>
          <p className="text-xs text-[#6B7280]">{isClone ? "Create a new consignment order based on an existing one" : "Create a new consignment order for a customer"}</p>
        </div>
        <Button variant="outline" onClick={() => navigate("/consignment")}>Cancel</Button>
        <Button
          variant="outline"
          onClick={() => handleSubmit("DRAFT")}
          onMouseEnter={() => setPendingStatus("DRAFT")}
          disabled={saving}
        >
          <Save className="h-4 w-4" />
          {saving && pendingStatus === "DRAFT" ? "Saving..." : "Save as Draft"}
        </Button>
        <Button
          onClick={() => handleSubmit("CONFIRMED")}
          onMouseEnter={() => setPendingStatus("CONFIRMED")}
          disabled={saving}
          className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]"
        >
          <Save className="h-4 w-4" />
          {saving && pendingStatus === "CONFIRMED" ? "Creating..." : "Create"}
        </Button>
      </div>

      <div className="grid gap-6 grid-cols-1 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="pb-3"><CardTitle>Order Details</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Customer *</label>
                <SearchableSelect
                  value={customerId}
                  onChange={(cid) => {
                    setCustomerId(cid);
                    const cust = customers.find(c => c.id === cid);
                    const hubs = cust?.deliveryHubs || [];
                    if (hubs.length === 1) {
                      setDeliveryHubId(hubs[0].id);
                    } else {
                      setDeliveryHubId("");
                    }
                  }}
                  options={customers.map(c => ({ value: c.id, label: `${c.code} - ${c.name}` }))}
                  placeholder="Select customer..."
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Delivery Hub *</label>
                {selectedCustomer && (selectedCustomer.deliveryHubs?.length || 0) === 1 ? (
                  <div className="w-full rounded-md border border-[#E2DDD8] bg-[#FAF9F7] px-3 py-2 text-sm text-[#1F1D1B]">
                    {selectedCustomer.deliveryHubs![0].shortName} — {selectedCustomer.deliveryHubs![0].address?.substring(0, 50)}
                  </div>
                ) : (
                  <SearchableSelect
                    value={deliveryHubId}
                    onChange={setDeliveryHubId}
                    options={(selectedCustomer?.deliveryHubs || []).map(h => ({
                      value: h.id,
                      label: `${h.shortName} — ${h.address?.substring(0, 50) || ""}`,
                    }))}
                    placeholder={selectedCustomer ? "Select delivery hub..." : "Select customer first"}
                    disabled={!selectedCustomer}
                  />
                )}
              </div>
              {/* A "Customer Reference" box bound to `customerPOId` used to sit
                  here, and it was the other door onto BUG-2026-08-13-042:
                  `consignment_orders` has no customer-PO column, the CO POST
                  never read the field, so anything typed here was gone the
                  moment the order was created — and the edit screen then
                  reported "Save did NOT take effect" for the same reason. The
                  two real customer references, "Customer CO No." and
                  "Reference", are below and both persist. Do not re-add this
                  input without a column and a write path behind it. */}
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Customer CO No.</label>
                <Input value={customerCOId} onChange={(e) => setCustomerCOId(e.target.value)} placeholder="e.g. CO-12345" />
              </div>
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Reference</label>
                <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Optional reference" />
              </div>
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Company CO Date</label>
                <Input type="date" value={companyCODate} onChange={(e) => setCompanyCODate(e.target.value)} />
              </div>
              <div>
                <label className="block text-sm font-medium text-[#374151] mb-1.5">Customer Delivery Date</label>
                <Input type="date" value={customerDeliveryDate} onChange={(e) => setCustomerDeliveryDate(e.target.value)} />
              </div>
            </div>

            {selectedCustomer && (
              <div className="rounded-md bg-[#FAF9F7] border border-[#E2DDD8] p-3 text-sm">
                <div className="flex gap-6">
                  <span className="text-[#6B7280]">Hubs: <span className="font-medium text-[#1F1D1B]">{selectedCustomer.deliveryHubs?.length || 0}</span></span>
                  <span className="text-[#6B7280]">Terms: <span className="font-medium text-[#1F1D1B]">{selectedCustomer.creditTerms}</span></span>
                  <span className="text-[#6B7280]">Limit: <span className="font-medium text-[#1F1D1B]">{formatCurrency(selectedCustomer.creditLimitSen)}</span></span>
                  <span className="text-[#6B7280]">Outstanding: <span className="font-medium text-[#9C6F1E]">{formatCurrency(selectedCustomer.outstandingSen)}</span></span>
                </div>
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-[#374151] mb-1.5">Notes</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                className="w-full rounded-md border border-[#E2DDD8] bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32]/20 focus:border-[#6B5C32]"
                placeholder="Internal notes..."
              />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3"><CardTitle>Summary</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div className="flex justify-between text-sm"><span className="text-[#6B7280]">Total Qty</span><span className="font-medium">{totalQty}</span></div>
            <div className="flex justify-between text-sm"><span className="text-[#6B7280]">Line Items</span><span className="font-medium">{items.filter(l => l.productId).length}</span></div>
            <hr className="border-[#E2DDD8]" />
            <div className="flex justify-between text-sm"><span className="text-[#6B7280]">Subtotal</span><span className="font-medium amount">{formatCurrency(subtotal)}</span></div>
            <div className="flex justify-between text-lg font-bold"><span>Total</span><span className="text-[#6B5C32]">{formatCurrency(subtotal)}</span></div>
            <div className="text-xs text-[#9CA3AF]">Status will be set to {pendingStatus === "CONFIRMED" ? "CONFIRMED" : "DRAFT"}</div>
          </CardContent>
        </Card>
      </div>

      {/* Line Items */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle>Line Items ({items.length})</CardTitle>
            <Button variant="outline" size="sm" onClick={addItem}>
              <Plus className="h-4 w-4" /> Add Item
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4" {...LINE_GRID_PROPS}>
          {items.map((item, idx) => (
            <LineItemCard
              key={item._uid}
              item={item}
              idx={idx}
              products={products}
              fabrics={fabrics}
              onSelectProduct={selectProduct}
              onSelectFabric={selectFabric}
              onSelectGap={selectGap}
              onSelectDivan={selectDivan}
              onSelectLeg={selectLeg}
              onSelectSeatHeight={selectSeatHeight}
              onToggleSpecialOrder={toggleSpecialOrder}
              onSetCustomSpecials={setCustomSpecials}
              onAddSofaModules={addSofaModules}
              onUpdate={updateItem}
              onRemove={removeItem}
              canRemove={items.length > 1}
              getUnitPrice={getUnitPrice}
              getLineTotal={getLineTotal}
              getTotalHeight={getTotalHeight}
              maintenanceConfig={maintenanceConfig}
            />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Line Item Card ──────────────────────────────────────────

type LineItemCardProps = {
  item: LineItem;
  idx: number;
  products: Product[];
  fabrics: FabricItem[];
  onSelectProduct: (idx: number, id: string) => void;
  onSelectFabric: (idx: number, id: string) => void;
  onSelectGap: (idx: number, v: string) => void;
  onSelectDivan: (idx: number, v: string) => void;
  onSelectLeg: (idx: number, v: string) => void;
  onSelectSeatHeight: (idx: number, v: string) => void;
  onToggleSpecialOrder: (idx: number, code: string) => void;
  onSetCustomSpecials: (idx: number, customs: CustomSpecial[]) => void;
  onAddSofaModules: (idx: number, moduleProductIds: string[]) => void;
  onUpdate: (idx: number, u: Partial<LineItem>) => void;
  onRemove: (idx: number) => void;
  canRemove: boolean;
  getUnitPrice: (item: LineItem) => number;
  getLineTotal: (item: LineItem) => number;
  getTotalHeight: (item: LineItem) => number;
  maintenanceConfig: Record<string, MaintenanceConfigValue[]> | null;
};

function LineItemCard({
  item, idx, products, fabrics,
  onSelectProduct, onSelectFabric,
  onSelectGap, onSelectDivan, onSelectLeg, onSelectSeatHeight,
  onToggleSpecialOrder, onSetCustomSpecials, onAddSofaModules, onUpdate, onRemove, canRemove,
  getUnitPrice, getLineTotal, getTotalHeight, maintenanceConfig,
}: LineItemCardProps) {
  const [showSpecialOrders, setShowSpecialOrders] = useState(false);
  const [showModuleDropdown, setShowModuleDropdown] = useState(false);
  const [checkedModules, setCheckedModules] = useState<string[]>([]);
  // Derive the current divan dropdown value from the inches stored.
  // Same lookup-vs-display issue as gapValue (below): the saved divan
  // height may be a maintenance-config value that isn't in the hardcoded
  // divanHeightOptions fallback. Format the inches directly so any saved
  // value renders correctly in the <select>.
  const divanValue = useMemo(() => {
    if (item.divanHeightInches == null) return "";
    return `${item.divanHeightInches}"`;
  }, [item.divanHeightInches]);

  // Derive leg dropdown value. Null / 0 / undefined all mean the customer
  // declined a leg — show "No Leg" so the field always carries a selection
  // that comes from the variants config (never blank, per user SOP).
  // Same maintenance-config tolerance as divanValue — render any saved
  // inches directly so a user-added leg height (e.g. 7") still displays.
  const legValue = useMemo(() => {
    if (item.legHeightInches == null || item.legHeightInches === 0) return "No Leg";
    return `${item.legHeightInches}"`;
  }, [item.legHeightInches]);

  // Derive gap dropdown value. The saved gap may be a value the user added
  // via Product Maintenance (e.g. 14") that isn't in the hardcoded
  // gapHeightOptions fallback range (4"-10"). Format the inches directly
  // so the <select> shows whatever value was saved, regardless of whether
  // the maintenance config has loaded yet — when it does load, the option
  // with the same string is auto-selected. Without this, gapInches=14
  // produced gapValue="" and the field rendered as "-".
  const gapValue = useMemo(() => {
    if (item.gapInches == null) return "";
    return `${item.gapInches}"`;
  }, [item.gapInches]);

  // Helper: extract string values from a config array that may contain
  // PricedOption objects ({ value, priceSen }) or plain strings
  function extractValues(arr: unknown[]): string[] {
    return arr.map(v => (typeof v === "object" && v && "value" in v) ? (v as {value:string}).value : String(v));
  }

  const isSofa = item.itemCategory === "SOFA";

  // Options derived from the maintenance config (kv_config:variants-config)
  // — treat the config as the source of truth. The hardcoded *Options lists
  // are fallbacks used only when the config hasn't hydrated yet; they must
  // not be used to filter the config's contents, otherwise any value the
  // user adds in Product Maintenance above the hardcoded range (e.g. gap
  // 11"–20", a custom special-order name) silently drops out of the SO
  // dropdowns. Map each config entry into the existing option shape and
  // carry its saved priceSen through as the surcharge so pricing still
  // works for user-added entries.
  function configToHeightOptions(arr: unknown[]): { height: string; surcharge: number }[] {
    return arr.map((v) => ({
      height:
        typeof v === "object" && v && "value" in v
          ? String((v as { value: unknown }).value)
          : String(v),
      surcharge:
        typeof v === "object" && v && "priceSen" in v
          ? Number((v as { priceSen: unknown }).priceSen) || 0
          : 0,
    }));
  }

  const availableDivanHeights = useMemo(() => {
    if (!maintenanceConfig?.divanHeights) return divanHeightOptions;
    return configToHeightOptions(maintenanceConfig.divanHeights);
  }, [maintenanceConfig]);

  const availableLegHeights = useMemo(() => {
    const key = isSofa ? "sofaLegHeights" : "legHeights";
    if (!maintenanceConfig?.[key]) return legHeightOptions;
    return configToHeightOptions(maintenanceConfig[key]);
  }, [maintenanceConfig, isSofa]);

  const availableSofaSizes = useMemo(() => {
    if (!maintenanceConfig?.sofaSizes) return SEAT_HEIGHT_OPTIONS as unknown as string[];
    return extractValues(maintenanceConfig.sofaSizes);
  }, [maintenanceConfig]);

  const availableGapHeights = useMemo(() => {
    if (!maintenanceConfig?.gaps) return gapHeightOptions;
    return extractValues(maintenanceConfig.gaps);
  }, [maintenanceConfig]);

  const availableSpecials = useMemo(() => {
    const key = isSofa ? "sofaSpecials" : "specials";
    if (!maintenanceConfig?.[key]) return specialOrderOptions;
    return maintenanceConfig[key].map((v) => {
      const value =
        typeof v === "object" && v && "value" in v
          ? String((v as { value: unknown }).value)
          : String(v);
      const surcharge =
        typeof v === "object" && v && "priceSen" in v
          ? Number((v as { priceSen: unknown }).priceSen) || 0
          : 0;
      // Fall back to matching an existing hardcoded option's code/notes so
      // any pricing rule tied to the code keeps working; otherwise derive
      // a stable code from the name.
      const matched = specialOrderOptions.find((o) => o.name === value);
      return matched
        ? { ...matched, surcharge }
        : {
            code: value.toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
            name: value,
            surcharge,
            notes: "",
          };
    });
  }, [maintenanceConfig, isSofa]);

  // Helper: get config surcharge for a given option value, or fall back to default
  function getConfigSurcharge(cfgKey: string, value: string, defaultSurcharge: number): number {
    if (!maintenanceConfig?.[cfgKey]) return defaultSurcharge;
    const entry = maintenanceConfig[cfgKey].find((e: {value:string; priceSen:number} | string) =>
      typeof e === "object" && e.value === value
    );
    return (entry && typeof entry === "object") ? entry.priceSen : defaultSurcharge;
  }

  // Fabrics are managed in Inventory → Fabrics; show all in SO dropdown
  const availableFabrics = fabrics;

  const totalHeight = getTotalHeight(item);
  const unitPrice = getUnitPrice(item);
  const lineTotal = getLineTotal(item);

  const selectClass = "w-full rounded border border-[#E2DDD8] px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-[#6B5C32]/20";

  return (
    <div data-line-row="" className="rounded-md border border-[#E2DDD8] p-4 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-[#6B5C32]">Line {idx + 1}</span>
          {item.itemCategory && <Badge>{item.itemCategory}</Badge>}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold amount">{formatCurrency(lineTotal)}</span>
          <Button variant="ghost" size="icon" className="h-7 w-7 text-[#9A3A2D] hover:text-[#7A2E24]" onClick={() => onRemove(idx)} disabled={!canRemove}>
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Category / Model (sofa) / Product / Fabric row */}
      {(() => {
        const catProducts = products.filter(p => p.category === item.itemCategory);
        const isSofa = item.itemCategory === "SOFA";
        // For sofa: get unique models
        const sofaModels = isSofa ? [...new Set(catProducts.map(p => p.baseModel))].sort() : [];
        // For sofa: filter products by selected model
        const filteredProducts = isSofa && item.baseModel
          ? catProducts.filter(p => p.baseModel === item.baseModel)
          : catProducts;

        // Product-first flow: users pick a product directly (across every
        // category) and itemCategory / baseModel / sizeLabel bind themselves
        // from the product record via selectProduct(). Sofa still has its
        // bulk "Modules" multi-select flow, but it's opt-in — click the
        // Model dropdown below to clear the picked product and re-enter
        // the checkbox picker. No category picker up front.
        return (
          <div className={`grid gap-3 ${isSofa ? "grid-cols-[130px_1fr_140px_1fr]" : "grid-cols-[1fr_140px_1fr]"}`}>
            {/* Sofa: Model selector */}
            {isSofa && (
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">Model *</label>
                <SearchableSelect
                  value={item.baseModel}
                  onChange={(val) => {
                    onUpdate(idx, {
                      baseModel: val,
                      productId: "", productCode: "", productName: "",
                      sizeCode: "", sizeLabel: "", basePriceSen: 0, seatHeight: "",
                    });
                  }}
                  options={sofaModels.map(m => ({ value: m, label: m }))}
                  placeholder="Select model..."
                  className={selectClass}
                />
              </div>
            )}

            <div>
              <label className="block text-xs text-[#9CA3AF] mb-1">{isSofa ? "Module(s) *" : "Product *"}</label>
              {isSofa ? (
                item.productId ? (
                  <div className="h-[34px] flex items-center px-2 rounded border border-[#E2DDD8] bg-[#FAF9F7] text-sm">
                    {item.productCode} - {item.productName}
                  </div>
                ) : (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => { if (!item.baseModel) return; setShowModuleDropdown(!showModuleDropdown); }}
                      disabled={!item.baseModel}
                      className={`${selectClass} h-[34px] text-left flex items-center justify-between`}
                    >
                      <span className={checkedModules.length > 0 ? "text-[#1F1D1B]" : "text-[#9CA3AF]"}>
                        {checkedModules.length > 0
                          ? `${checkedModules.length} module${checkedModules.length > 1 ? "s" : ""} selected`
                          : !item.baseModel ? "Select model first" : "Select modules..."}
                      </span>
                      <ChevronDown className="h-3.5 w-3.5 text-[#9CA3AF]" />
                    </button>
                    {showModuleDropdown && (
                      <div className="absolute z-50 mt-1 w-full max-h-56 overflow-y-auto rounded-md border border-[#E2DDD8] bg-white shadow-lg">
                        {filteredProducts.map(p => {
                          const isChecked = checkedModules.includes(p.id);
                          return (
                            <label key={p.id} className={`flex items-center gap-2 px-3 py-2 text-sm cursor-pointer transition-colors ${isChecked ? "bg-[#6B5C32]/10" : "hover:bg-[#FAF9F7]"}`}>
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => setCheckedModules(prev => prev.includes(p.id) ? prev.filter(id => id !== p.id) : [...prev, p.id])}
                                className="rounded border-[#D1D5DB] text-[#6B5C32] focus:ring-[#6B5C32]/20"
                              />
                              <span className="flex-1">{p.code} - {p.name}</span>
                            </label>
                          );
                        })}
                        {filteredProducts.length > 0 && (
                          <div className="sticky bottom-0 border-t border-[#E2DDD8] bg-white p-2 flex justify-between items-center">
                            <button type="button" onClick={() => setCheckedModules(prev => prev.length === filteredProducts.length ? [] : filteredProducts.map(p => p.id))} className="text-xs text-[#6B5C32] hover:text-[#4A3F22] font-medium">
                              {checkedModules.length === filteredProducts.length ? "Deselect All" : "Select All"}
                            </button>
                            <Button variant="primary" size="sm" disabled={checkedModules.length === 0} onClick={() => { onAddSofaModules(idx, checkedModules); setCheckedModules([]); setShowModuleDropdown(false); }}>
                              <Check className="h-3.5 w-3.5" />
                              Add {checkedModules.length} Item{checkedModules.length !== 1 ? "s" : ""}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              ) : (
                <SearchableSelect
                  value={item.productId}
                  onChange={(val) => {
                    // SOFA lines are built through the multi-module checkbox
                    // picker — a single pick here must NOT lock the line to
                    // one module. Seed itemCategory + baseModel only, drop
                    // the picked module into checkedModules, and flip the
                    // dropdown open so the user can add sibling modules in
                    // the same action before clicking "Add N Items".
                    // BEDFRAME / ACCESSORY stay on the single-select path.
                    const picked = products.find((p) => p.id === val);
                    if (picked?.category === "SOFA") {
                      onUpdate(idx, {
                        itemCategory: "SOFA",
                        baseModel: picked.baseModel,
                        productId: "",
                        productCode: "",
                        productName: "",
                        sizeCode: "",
                        sizeLabel: "",
                        basePriceSen: 0,
                        seatHeight: "",
                      });
                      setCheckedModules([picked.id]);
                      setShowModuleDropdown(true);
                    } else {
                      onSelectProduct(idx, val);
                    }
                  }}
                  // Always show the full catalog across every category so the
                  // user can switch between BEDFRAME / SOFA / ACCESSORY on the
                  // same line without a separate Category dropdown to clear —
                  // selectProduct() rebinds itemCategory from the chosen
                  // product. Category suffix on the label makes the jump
                  // visible in the dropdown.
                  options={products.map(p => ({
                    value: p.id,
                    label: `${p.code} - ${p.name} · ${p.category}`,
                  }))}
                  placeholder="Search any product..."
                  className={selectClass}
                />
              )}
            </div>

            {!isSofa && (
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">Size</label>
                <div className="h-[34px] flex items-center px-2 rounded border border-[#E2DDD8] bg-[#FAF9F7] text-sm">
                  {item.sizeLabel || "-"}
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs text-[#9CA3AF] mb-1">Fabric *</label>
              <SearchableSelect
                value={item.fabricCode}
                onChange={(val) => onSelectFabric(idx, val)}
                options={availableFabrics.map(f => ({ value: f.code, label: `${f.code} - ${f.name}` }))}
                placeholder="Select fabric..."
                className={selectClass}
              />
            </div>
          </div>
        );
      })()}

      {/* Qty / Configuration (category-dependent) */}
      {item.itemCategory === "ACCESSORY" ? (
        // Accessories (pillows etc.) need nothing beyond SKU + fabric + qty —
        // no seat size, no heights, no special-order modules. Fabric is
        // already picked in the SKU / fabric pair above; this strip just
        // carries the quantity and the derived base price.
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Qty</label>
            <Input type="number" onFocus={(e) => e.currentTarget.select()} min={1} value={item.quantity} onChange={(e) => onUpdate(idx, { quantity: parseInt(e.target.value) || 1 })} className="h-8" />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Base Price (RM)</label>
            <MoneyInput value={item.basePriceSen / 100} onChange={(rm) => onUpdate(idx, { basePriceSen: Math.round((rm ?? 0) * 100) })} className="h-8" />
          </div>
        </div>
      ) : item.itemCategory === "SOFA" ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Qty</label>
            <Input type="number" onFocus={(e) => e.currentTarget.select()} min={1} value={item.quantity} onChange={(e) => onUpdate(idx, { quantity: parseInt(e.target.value) || 1 })} className="h-8" />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Seat Size *</label>
            <SearchableSelect
              value={item.seatHeight}
              onChange={(val) => onSelectSeatHeight(idx, val)}
              options={availableSofaSizes.map(h => ({ value: h, label: h }))}
              placeholder="Select size..."
              className={`${selectClass} h-8`}
            />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Leg</label>
            <SearchableSelect
              value={legValue}
              onChange={(val) => onSelectLeg(idx, val)}
              options={availableLegHeights.map(o => {
                const sc = getConfigSurcharge(isSofa ? "sofaLegHeights" : "legHeights", o.height, o.surcharge);
                return { value: o.height, label: `${o.height}${sc > 0 ? ` (+RM${(sc / 100).toFixed(0)})` : ""}` };
              })}
              placeholder="Select leg..."
              className={`${selectClass} h-8`}
            />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Base Price (RM)</label>
            <MoneyInput value={item.basePriceSen / 100} onChange={(rm) => onUpdate(idx, { basePriceSen: Math.round((rm ?? 0) * 100) })} className="h-8" />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Qty</label>
            <Input type="number" onFocus={(e) => e.currentTarget.select()} min={1} value={item.quantity} onChange={(e) => onUpdate(idx, { quantity: parseInt(e.target.value) || 1 })} className="h-8" />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Base Price (RM)</label>
            <div className={`h-8 flex items-center justify-end px-2 rounded border text-sm ${
              item.basePriceSen > 0
                ? "border-[#E2DDD8] bg-[#FAF9F7] text-[#111827] font-medium"
                : "border-dashed border-[#E8D597] bg-[#FAEFCB] text-[#9C6F1E] text-xs"
            }`}>
              {item.basePriceSen > 0 ? (item.basePriceSen / 100).toFixed(0) : "Select fabric"}
            </div>
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Gap</label>
            <SearchableSelect
              value={gapValue}
              onChange={(val) => onSelectGap(idx, val)}
              options={availableGapHeights.map(g => ({ value: g, label: g }))}
              placeholder="-"
              allowClear
              className={`${selectClass} h-8`}
            />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Divan Height</label>
            <SearchableSelect
              value={divanValue}
              onChange={(val) => onSelectDivan(idx, val)}
              options={availableDivanHeights.map(o => {
                const sc = getConfigSurcharge("divanHeights", o.height, o.surcharge);
                return { value: o.height, label: `${o.height}${sc > 0 ? ` (+RM${(sc / 100).toFixed(0)})` : ""}` };
              })}
              placeholder="-"
              allowClear
              className={`${selectClass} h-8`}
            />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Leg Height</label>
            <SearchableSelect
              value={legValue}
              onChange={(val) => onSelectLeg(idx, val)}
              options={availableLegHeights.map(o => {
                const sc = getConfigSurcharge(isSofa ? "sofaLegHeights" : "legHeights", o.height, o.surcharge);
                return { value: o.height, label: `${o.height}${sc > 0 ? ` (+RM${(sc / 100).toFixed(0)})` : ""}` };
              })}
              placeholder="-"
              allowClear
              className={`${selectClass} h-8`}
            />
          </div>
          <div>
            <label className="block text-xs text-[#9CA3AF] mb-1">Total Height</label>
            <div className="h-8 flex items-center px-2 rounded border border-[#E2DDD8] bg-[#FAF9F7] text-sm font-medium">
              {totalHeight > 0 ? `${totalHeight}"` : "-"}
            </div>
          </div>
        </div>
      )}

      {/* Special Orders multi-select — pillows have no surcharge modules */}
      {item.itemCategory !== "ACCESSORY" && (
      <div>
        <button
          type="button"
          onClick={() => setShowSpecialOrders(!showSpecialOrders)}
          className="flex items-center gap-1.5 text-xs font-medium text-[#6B5C32] hover:text-[#4A3F22] transition-colors"
        >
          {showSpecialOrders ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          Special Orders ({item.specialOrders.length} selected)
        </button>

        {item.specialOrders.length > 0 && !showSpecialOrders && (
          <div className="flex flex-wrap gap-1 mt-1.5">
            {item.specialOrders.map(code => {
              const opt = availableSpecials.find(o => o.code === code);
              if (!opt) return null;
              const sc = getConfigSurcharge(isSofa ? "sofaSpecials" : "specials", opt.name, opt.surcharge);
              return (
                <Badge key={code} className="text-xs font-normal">
                  {opt.name}
                  {sc !== 0 && (
                    <span className={sc > 0 ? "text-[#9C6F1E] ml-1" : "text-[#4F7C3A] ml-1"}>
                      {sc > 0 ? "+" : ""}{formatCurrency(sc)}
                    </span>
                  )}
                </Badge>
              );
            })}
          </div>
        )}

        {showSpecialOrders && (
          <div className="mt-2 rounded-md border border-[#E2DDD8] bg-[#FAF9F7] p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {availableSpecials.map(opt => {
              const checked = item.specialOrders.includes(opt.code);
              const sc = getConfigSurcharge(isSofa ? "sofaSpecials" : "specials", opt.name, opt.surcharge);
              return (
                <label
                  key={opt.code}
                  className={`flex items-start gap-2 p-2 rounded cursor-pointer text-sm transition-colors ${checked ? "bg-[#6B5C32]/10 border border-[#6B5C32]/30" : "hover:bg-white border border-transparent"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleSpecialOrder(idx, opt.code)}
                    className="mt-0.5 rounded border-[#D1D5DB] text-[#6B5C32] focus:ring-[#6B5C32]/20"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-[#374151]">{opt.name}</div>
                    <div className="text-xs text-[#9CA3AF]">
                      {sc > 0 && <span className="text-[#9C6F1E]">+{formatCurrency(sc)}</span>}
                      {sc < 0 && <span className="text-[#4F7C3A]">{formatCurrency(sc)}</span>}
                      {sc === 0 && <span>RM 0</span>}
                      {opt.notes && <span className="ml-1">({opt.notes})</span>}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {/* Other (custom): free-text specials, as on Sales Order (HK-0123). */}
        <div className="mt-3">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-medium text-[#374151]">
              Other (custom)
              {item.customSpecials.length > 0 && (
                <span className="text-[#9CA3AF] font-normal ml-1">
                  ({item.customSpecials.length})
                </span>
              )}
            </span>
            <button
              type="button"
              onClick={() => onSetCustomSpecials(idx, [...item.customSpecials, { description: "", surchargeSen: 0 }])}
              className="text-xs font-medium text-[#6B5C32] hover:text-[#4A3F22] transition-colors flex items-center gap-1"
            >
              <Plus className="h-3 w-3" />
              Add custom
            </button>
          </div>
          {item.customSpecials.length > 0 && (
            <div className="space-y-1.5">
              {item.customSpecials.map((cs, csIdx) => (
                <div
                  key={csIdx}
                  className="flex items-center gap-2 rounded-md border border-[#E2DDD8] bg-[#FAF9F7] p-2"
                >
                  <Input
                    value={cs.description}
                    onChange={(e) => onSetCustomSpecials(idx, item.customSpecials.map((c, i) => (i === csIdx ? { ...c, description: e.target.value } : c)))}
                    placeholder="e.g. Custom Foam Density 35D"
                    className="h-8 flex-1 text-sm"
                  />
                  <div className="flex items-center gap-1">
                    <span className="text-xs text-[#9CA3AF]">RM</span>
                    <MoneyInput
                      value={cs.surchargeSen / 100}
                      onChange={(rm) => onSetCustomSpecials(idx, item.customSpecials.map((c, i) => (i === csIdx ? { ...c, surchargeSen: Math.round((rm ?? 0) * 100) } : c)))}
                      className="h-8 w-24 text-sm"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => onSetCustomSpecials(idx, item.customSpecials.filter((_, i) => i !== csIdx))}
                    className="p-1 rounded text-[#9CA3AF] hover:text-[#B91C1C] hover:bg-[#FEE2E2] transition-colors"
                    aria-label="Remove custom special"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      )}

      {/* Per-line Discount (migration 0179) */}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs text-[#9CA3AF] mb-1">Discount (RM or %)</label>
          <DiscountInput
            baseAmountSen={getUnitPrice(item) * item.quantity}
            valueSen={item.discountSen || null}
            onChange={(sen) => onUpdate(idx, { discountSen: sen ?? 0 })}
            className="h-8"
          />
        </div>
        <div className="flex flex-col justify-end">
          <span className="text-xs text-[#9CA3AF] mb-1">Line Total</span>
          <span className="text-sm font-semibold text-[#1F1D1B] amount">{formatCurrency(getLineTotal(item))}</span>
        </div>
      </div>

      {/* Line Notes */}
      <div>
        <label className="block text-xs text-[#9CA3AF] mb-1">Line Notes</label>
        <Input value={item.notes} onChange={(e) => onUpdate(idx, { notes: e.target.value })} placeholder="Optional notes for this line..." className="h-8" />
      </div>

      {/* WIP Preview (Bedframe) */}
      {item.itemCategory === "BEDFRAME" && item.productCode && (() => {
        const wips = generateBedframeWIPs(item);
        if (wips.length === 0) return null;
        return (
          <div className="border-t border-[#E2DDD8] pt-2">
            <div className="text-xs font-medium text-[#374151] mb-1.5">Auto-generated WIP Components</div>
            <div className="space-y-1">
              {wips.map((wip, i) => (
                <div key={i} className="flex items-center gap-2 text-xs">
                  <span className={`px-1.5 py-0.5 rounded font-semibold ${
                    wip.type === "HB" ? "bg-[#FAEFCB] text-[#9C6F1E]" : "bg-[#E0EDF0] text-[#3E6570]"
                  }`}>
                    {wip.type}
                  </span>
                  <span className="font-mono text-[#1F1D1B]">{wip.code}</span>
                  <span className="text-[#9CA3AF]">× {wip.qty}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      {/* WIP Preview (Sofa) */}
      {item.itemCategory === "SOFA" && item.productCode && item.seatHeight && (() => {
        const wips = generateSofaWIPs(item);
        if (wips.length === 0) return null;
        return (
          <div className="border-t border-[#E2DDD8] pt-2">
            <div className="text-xs font-medium text-[#374151] mb-1.5">Auto-generated WIP Components</div>
            <div className="space-y-1">
              {wips.map((wip, i) => (
                <div key={i} className="flex items-center gap-2 text-xs">
                  <span className={`px-1.5 py-0.5 rounded font-semibold ${
                    wip.type === "BASE" ? "bg-[#FAEFCB] text-[#9C6F1E]" : wip.type === "CUSHION" ? "bg-[#E0EDF0] text-[#3E6570]" : "bg-[#EEF3E4] text-[#4F7C3A]"
                  }`}>
                    {wip.type}
                  </span>
                  <span className="font-mono text-[#1F1D1B]">{wip.code}</span>
                  <span className="text-[#9CA3AF]">x {wip.qty}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      {/* Price Breakdown */}
      <div className="border-t border-[#E2DDD8] pt-2">
        <div className="text-xs text-[#6B7280] space-y-0.5 font-mono">
          <div className="flex justify-between">
            <span>Base Price{item.itemCategory === "SOFA" && item.seatHeight ? ` (${item.seatHeight})` : ""}:</span>
            <span>{formatCurrency(item.basePriceSen)}</span>
          </div>
          {item.itemCategory !== "SOFA" && item.divanPriceSen !== 0 && (
            <div className="flex justify-between">
              <span>Divan ({divanValue}):</span>
              <span className="text-[#9C6F1E]">+{formatCurrency(item.divanPriceSen)}</span>
            </div>
          )}
          {item.itemCategory !== "SOFA" && item.legPriceSen !== 0 && (
            <div className="flex justify-between">
              <span>Leg ({legValue}):</span>
              <span className="text-[#9C6F1E]">+{formatCurrency(item.legPriceSen)}</span>
            </div>
          )}
          {item.itemCategory !== "SOFA" && item.totalHeightPriceSen !== 0 && (
            <div className="flex justify-between">
              <span>Total Height ({totalHeight}&quot;):</span>
              <span className="text-[#9C6F1E]">+{formatCurrency(item.totalHeightPriceSen)}</span>
            </div>
          )}
          {item.specialOrders.length > 0 && item.specialOrders.map(code => {
            const opt = availableSpecials.find(o => o.code === code);
            if (!opt) return null;
            const sc = getConfigSurcharge(isSofa ? "sofaSpecials" : "specials", opt.name, opt.surcharge);
            if (sc === 0) return null;
            return (
              <div key={code} className="flex justify-between">
                <span>{opt.name}:</span>
                <span className={sc > 0 ? "text-[#9C6F1E]" : "text-[#4F7C3A]"}>
                  {sc > 0 ? "+" : ""}{formatCurrency(sc)}
                </span>
              </div>
            );
          })}
          {/* Combo discount — mirrors sales/create.tsx and the shared rule. */}
          {item.specialOrders.includes("HB_FULL_COVER") && item.specialOrders.includes("DIVAN_TOP_COVER") && (
            <div className="flex justify-between text-[#3E6570]">
              <span>HB + Divan Top Cover (combined discount):</span>
              <span>− RM {(HB_DIVAN_TOP_COMBO_DISCOUNT_SEN / 100).toFixed(2)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-dashed border-[#D1D5DB] pt-1 mt-1 text-sm font-semibold text-[#1F1D1B]">
            <span>Unit Price:</span>
            <span>{formatCurrency(unitPrice)}</span>
          </div>
          {item.quantity > 1 && (
            <div className="flex justify-between text-sm font-bold text-[#6B5C32]">
              <span>Line Total ({item.quantity} pcs):</span>
              <span>{formatCurrency(lineTotal)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
