// ---------------------------------------------------------------------------
// SpecialsChangeModal: change the special order of one line on an SO whose full
// Edit is locked (HK-0234). PATCH /api/sales-orders/:id/specials decides whether
// it is allowed (nobody has started on that line) and says why not.
// Mount only while open.
// ---------------------------------------------------------------------------
import { humanizeError, serverWords } from "@/lib/humanize-error";
import { useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useCachedJson } from "@/lib/cached-fetch";
import { toCfgSpecials } from "@/lib/special-order-surcharge";
import { changeSpecials, offeredSpecials, parseSavedSpecials } from "@/lib/specials-change";
import { useFormDiscardGuard } from "@/lib/use-discard-guard";
import { formatCurrency } from "@/lib/utils";
import { mergeVariantsConfig } from "@/lib/variants-config-merge";
import type { SalesOrder } from "@/types";

interface SpecialsChangeModalProps {
  order: Pick<SalesOrder, "id" | "customerId" | "isServiceOrder" | "items">;
  onClose: () => void;
  onSaved: () => void;
}

type ConfigReply = { data?: Record<string, unknown> | null };

export function SpecialsChangeModal({ order, onClose, onSaved }: SpecialsChangeModalProps) {
  const [itemId, setItemId] = useState(order.items.length === 1 ? order.items[0].id : "");
  const [ticked, setTicked] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const guard = useFormDiscardGuard({ ticked }, { open: true, onClose, busy: saving });
  const master = useCachedJson<ConfigReply>("/api/kv-config/variants-config", 300);
  const own = useCachedJson<ConfigReply>(`/api/kv-config/${encodeURIComponent(`variants-config:${order.customerId}`)}`, 300);

  const item = order.items.find((i) => i.id === itemId);
  const list = toCfgSpecials(
    mergeVariantsConfig(master.data?.data, own.data?.data)?.[item?.itemCategory === "SOFA" ? "sofaSpecials" : "specials"],
  );
  const cfg = list?.length ? list : null;
  const current = parseSavedSpecials(item?.specialOrder ?? "", cfg);
  const selected = ticked ?? current.options;
  const loading = master.loading || own.loading;
  const failed = !loading && !!(master.error || own.error);
  const next = item && !loading && !failed ? changeSpecials(item, selected, cfg, order.isServiceOrder === true) : null;

  const toggle = (name: string) => setTicked(selected.includes(name) ? selected.filter((s) => s !== name) : [...selected, name]);

  const handleSave = async () => {
    if (!next) return;
    setSaving(true);
    setErrMsg("");
    try {
      const res = await fetch(`/api/sales-orders/${order.id}/specials`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId, specials: selected, unitPriceSen: next.unitPriceSen }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !json.success) {
        setErrMsg(serverWords(json.error, res.status, "Failed to change the special order"));
        return;
      }
      onSaved();
    } catch (e) {
      setErrMsg(humanizeError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" role="dialog" aria-modal="true" aria-label="Change Special Order">
      <div className="fixed inset-0 bg-black/40" onMouseDown={guard.onBackdrop} />
      <div className="relative bg-white rounded-lg shadow-xl border border-[#E2DDD8] w-full max-w-lg max-h-[90vh] overflow-y-auto mx-4 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold text-[#1F1D1B]">Change Special Order</h3>
          <button type="button" aria-label="Close" onClick={onClose} disabled={saving} className="text-[#9CA3AF] hover:text-[#374151] disabled:opacity-50">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-xs text-[#6B7280]">
          Changes one line, its price and its production order. Only possible before anyone starts on that line; the
          other lines may be in production. Reprint any production sheet already printed.
        </p>
        <div className="space-y-1">
          <label className="text-xs font-medium text-[#374151]">Line</label>
          <SearchableSelect
            value={itemId}
            onChange={(id) => { setItemId(id); setTicked(null); setErrMsg(""); }}
            options={order.items.map((i) => ({ value: i.id, label: `${i.lineSuffix} ${i.productCode} ${i.fabricCode}`.trim() }))}
            placeholder="Select line..."
            disabled={saving}
          />
        </div>

        {item && loading && <p className="text-sm text-[#6B7280]">Loading options…</p>}
        {item && failed && <p role="alert" className="text-sm text-[#7A2E24]">The options could not be loaded. Close this and try again.</p>}
        {item && next && (
          <>
            <fieldset disabled={saving} className="max-h-[40vh] overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1 rounded-md border border-[#E2DDD8] bg-[#FAF9F7] p-2">
              <legend className="sr-only">Special order options</legend>
              {offeredSpecials(cfg, current.options).map((o) => (
                <label key={o.value} className="flex items-start gap-2 p-2 rounded cursor-pointer text-sm hover:bg-white">
                  <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} className="mt-0.5" />
                  <span className="min-w-0">
                    <span className="block text-[#374151]">{o.value}</span>
                    {o.priceSen !== 0 && !order.isServiceOrder && (
                      <span className="block text-xs text-[#6B7280]">{o.priceSen > 0 ? "+" : ""}{formatCurrency(o.priceSen)}</span>
                    )}
                  </span>
                </label>
              ))}
            </fieldset>
            {current.other && <p className="text-xs text-[#6B7280]">Stays on the line: {current.other}</p>}
            <p className="text-sm text-[#1F1D1B]" aria-live="polite">
              Unit price {formatCurrency(item.unitPriceSen)}
              {next.unitPriceSen !== item.unitPriceSen && <> → <strong>{formatCurrency(next.unitPriceSen)}</strong></>}
            </p>
          </>
        )}

        {errMsg && (
          <div role="alert" className="rounded-md border border-[#E8B2A1] bg-[#F9E1DA] px-3 py-2 text-xs text-[#7A2E24]">{errMsg}</div>
        )}
        <div className="flex justify-end gap-3">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving || !next?.changed}>
            {saving ? "Saving…" : "Change Special Order"}
          </Button>
        </div>
      </div>
    </div>
  );
}
