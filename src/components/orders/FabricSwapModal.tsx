// ---------------------------------------------------------------------------
// FabricSwapModal — change one fabric to another on a confirmed SO whose full
// Edit is locked (HK-0211). PATCH /api/sales-orders/:id/fabric decides whether
// it is allowed (fabric work not started, same price tier) and says why not.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useCachedJson } from "@/lib/cached-fetch";
import { fabricSwapOptions } from "@/api/lib/so-fabric-swap";
import { humanizeError } from "@/lib/humanize-error";

interface FabricSwapModalProps {
  endpoint: string;
  /** Distinct fabric codes on the order's lines. */
  currentFabrics: string[];
  onClose: () => void;
  onSaved: (lines: number) => void;
}

export function FabricSwapModal({ endpoint, currentFabrics, onClose, onSaved }: FabricSwapModalProps) {
  const [from, setFrom] = useState(currentFabrics.length === 1 ? currentFabrics[0] : "");
  const [to, setTo] = useState("");
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const { data } = useCachedJson<{ data?: { fabricCode: string; fabricDescription?: string }[] }>("/api/fabric-tracking", 300);
  const options = fabricSwapOptions(data?.data ?? []);

  const handleSave = async () => {
    setSaving(true);
    setErrMsg("");
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromFabricCode: from, toFabricCode: to }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { lines?: number } };
      if (!res.ok || !json?.success) {
        setErrMsg(json?.error || `Failed to change fabric — ${humanizeError({ status: res.status })}`);
        return;
      }
      onSaved(Number(json.data?.lines) || 0);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : "Network error.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/40" onMouseDown={() => !saving && onClose()} />
      <div className="relative bg-white rounded-lg shadow-xl border border-[#E2DDD8] w-full max-w-md mx-4 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold text-[#1F1D1B]">Change Fabric</h3>
          <button onClick={onClose} disabled={saving} className="text-[#9CA3AF] hover:text-[#374151] disabled:opacity-50">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-xs text-[#6B7280]">
          Changes every line with this fabric, its production orders and job cards. Only possible before fabric
          cutting or sewing starts, and only to a fabric of the same price tier. Reprint any production sheet
          already printed.
        </p>
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-[#374151]">Current fabric</label>
            <SearchableSelect
              value={from}
              onChange={setFrom}
              options={currentFabrics.map((f) => ({ value: f, label: f }))}
              placeholder="Select fabric..."
              disabled={saving}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-[#374151]">New fabric</label>
            <SearchableSelect value={to} onChange={setTo} options={options} placeholder="Select fabric..." disabled={saving} />
          </div>
        </div>
        {errMsg && (
          <div className="rounded-md border border-[#E8B2A1] bg-[#F9E1DA] px-3 py-2 text-xs text-[#7A2E24]">{errMsg}</div>
        )}
        <div className="flex justify-end gap-3">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving || !from || !to || from === to}>
            {saving ? "Saving…" : "Change Fabric"}
          </Button>
        </div>
      </div>
    </div>
  );
}
