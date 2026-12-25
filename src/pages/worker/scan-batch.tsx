// "Scan many": the stickers scanned into a list, and the one Complete for all.
import { workerError } from "@/lib/worker-i18n";
import type { ScanCall } from "./scan-call";

export type BatchAnswer = {
  ok: boolean;
  already?: boolean;
  pending?: boolean;
  notDone?: boolean;
  code?: string;
  error?: string;
  blockedBy?: unknown[];
};
export type BatchItem = ScanCall & { key: string; poId: string; label: string; answer?: BatchAnswer; queued?: boolean };

/** The line's result in the worker's words. */
function lineText(t: (id: string) => string, a: BatchAnswer): string {
  if (a.ok) return a.pending ? t("scan.sentForApproval") : a.already ? t("scan.alreadyDone") : `${t("scan.complete")} ✓`;
  if (a.blockedBy?.length) {
    const names = a.blockedBy.map((b) => {
      const x = b as { departmentName?: string; departmentCode?: string } | string;
      return typeof x === "string" ? x : (x.departmentName ?? x.departmentCode ?? "");
    });
    return `${t("scan.blockedFinishFirst")} ${[...new Set(names)].filter(Boolean).join(", ")}`;
  }
  if (a.code === "PUNCH_IN_FIRST") return t("scan.deptNeedPunchIn");
  if (a.code === "NOT_ISSUED_TO_YOU") return t("scan.notIssuedToYou");
  if (a.code === "ISSUED_TO_OTHER") return t("scan.issuedToOther");
  return workerError(t, a.error);
}

export function BatchCard({
  t, items, sending, error, onComplete, onMore, onRemove, onClose,
}: {
  t: (id: string) => string;
  items: BatchItem[];
  sending: boolean;
  error: string;
  onComplete: () => void;
  onMore: () => void;
  onRemove: (key: string) => void;
  onClose: () => void;
}) {
  const open = items.filter((x) => !x.answer?.ok).length;
  const tried = items.some((x) => x.answer);
  return (
    <div className="bg-white rounded-xl p-4 border border-[#D8D2CC] space-y-3">
      {tried && (
        <p className="text-sm font-bold">
          {t("scan.batchResult").replace("{ok}", String(items.length - open)).replace("{no}", String(open))}
        </p>
      )}
      {error && <p className="text-sm text-[#9A3A2D]">{workerError(t, error)}</p>}
      <ul className="divide-y divide-[#EFEAE5]">
        {items.map((x) => (
          <li key={x.key} className="flex items-start justify-between gap-2 py-2 text-sm">
            <div className="min-w-0">
              <p className="break-words">{x.label}</p>
              {x.answer && (
                <p className={`text-xs ${x.answer.ok ? "text-[#2A6B4A]" : "text-[#9A3A2D] font-semibold"}`}>{lineText(t, x.answer)}</p>
              )}
            </div>
            {!x.answer?.ok && !sending && (
              <button type="button" onClick={() => onRemove(x.key)} className="shrink-0 px-2 text-lg leading-none text-[#8A8680]" aria-label={t("common.cancel")}>
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
      {open > 0 && (
        <button type="button" disabled={sending} onClick={onComplete} className="w-full h-14 rounded-full bg-[#3E6570] text-white font-bold text-lg disabled:opacity-60">
          {sending ? t("scan.batchSaving") : `${t("scan.complete")} (${open})`}
        </button>
      )}
      <div className="flex gap-2">
        <button type="button" disabled={sending} onClick={onMore} className="flex-1 h-11 rounded-lg border border-[#D8D2CC] text-sm font-semibold disabled:opacity-60">
          {t("scan.scanNext")}
        </button>
        <button type="button" disabled={sending} onClick={onClose} className="flex-1 h-11 rounded-lg border border-[#D8D2CC] text-sm font-semibold text-[#5A5550] disabled:opacity-60">
          {t("scan.batchClear")}
        </button>
      </div>
    </div>
  );
}

/** Stickers read while the line was down, or read later and needing a person. */
export function WaitingCard({
  t, items, onOpen, onRemove,
}: {
  t: (id: string) => string;
  items: { raw: string; note?: string }[];
  onOpen: (raw: string) => void;
  onRemove: (raw: string) => void;
}) {
  return (
    <div className="bg-white rounded-xl p-4 border border-[#D8D2CC] space-y-1">
      {items.some((w) => !w.note) && <p className="text-sm font-bold">{t("scan.batchNotSent")}</p>}
      <ul className="divide-y divide-[#EFEAE5]">
        {items.map((w) => (
          <li key={w.raw} className="flex items-center justify-between gap-2 text-sm">
            <button type="button" onClick={() => onOpen(w.raw)} className="min-w-0 flex-1 py-2 text-left break-all">
              {/[?&]po=([^&#]+)/.exec(w.raw)?.[1] ?? w.raw.slice(-32)}
              {w.note && <span className="block text-xs text-[#9A3A2D] font-semibold">{w.note}</span>}
            </button>
            <button type="button" onClick={() => onRemove(w.raw)} className="shrink-0 px-2 text-lg leading-none text-[#8A8680]" aria-label={t("common.cancel")}>
              ×
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
