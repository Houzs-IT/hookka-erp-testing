// ---------------------------------------------------------------------------
// PoNumberEditModal — change an SO's Customer PO number from the detail page
// (HK-0210). Sends a header-only PUT /api/sales-orders/:id (no items), so the
// HK-0207 item lock on confirmed orders does not apply.
// Mount it only while open so the input starts from the current number.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useFormDiscardGuard } from "@/lib/use-discard-guard";
import { humanizeError } from "@/lib/humanize-error";

interface PoNumberEditModalProps {
  open: boolean;
  endpoint: string;
  currentPoNumber: string | null | undefined;
  onClose: () => void;
  onSaved: () => void;
}

export function PoNumberEditModal({ open, endpoint, currentPoNumber, onClose, onSaved }: PoNumberEditModalProps) {
  const [poNumber, setPoNumber] = useState(currentPoNumber ?? "");
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const guard = useFormDiscardGuard({ poNumber }, { open, onClose, busy: saving });

  if (!open) return null;

  const trimmed = poNumber.trim();
  const changed = trimmed !== (currentPoNumber ?? "");

  const handleSave = async () => {
    setSaving(true);
    setErrMsg("");
    let res: Response;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any;
    try {
      res = await fetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerPOId: trimmed }),
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      setSaving(false);
      setErrMsg(e instanceof Error ? e.message : "Network error.");
      return;
    }
    setSaving(false);
    if (!res.ok || !data?.success) {
      setErrMsg(data?.error || `Failed to update the PO number — ${humanizeError({ status: res.status })}`);
      return;
    }
    onSaved();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/40" onMouseDown={guard.onBackdrop} />
      <div className="relative bg-white rounded-lg shadow-xl border border-[#E2DDD8] w-full max-w-md mx-4 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold text-[#1F1D1B]">Change Customer PO No.</h3>
          <button onClick={onClose} disabled={saving} className="text-[#9CA3AF] hover:text-[#374151] disabled:opacity-50">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-xs text-[#6B7280]">
          Saves immediately and writes an audit row. Items and production are not touched.
        </p>

        <div className="space-y-1">
          <label className="text-xs font-medium text-[#374151]">Customer PO No.</label>
          <Input value={poNumber} onChange={(e) => setPoNumber(e.target.value)} disabled={saving} autoFocus />
        </div>

        {errMsg && (
          <div className="rounded-md border border-[#E8B2A1] bg-[#F9E1DA] px-3 py-2 text-xs text-[#7A2E24]">
            {errMsg}
          </div>
        )}

        <div className="flex justify-end gap-3">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving || !changed}>
            {saving ? "Saving…" : "Save PO No."}
          </Button>
        </div>
      </div>
    </div>
  );
}
