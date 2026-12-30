// "Scan many": the stickers scanned into a list, and the one Complete for all.
import { X } from "lucide-react";
import { workerError } from "@/lib/worker-i18n";
import type { ScanCall } from "./scan-call";
import { NotClockedIn } from "./scan-cards";
import { fill } from "@/lib/scan/rack-said";
import { lineNotice } from "./scan-notices";
import type { T } from "./scan-types";

export type BatchAnswer = {
  ok: boolean;
  already?: boolean;
  /** `already`, and by this worker. */
  mine?: boolean;
  /** Stock filled this step: nobody has to scan it. */
  fromStock?: boolean;
  pending?: boolean;
  notDone?: boolean;
  code?: string;
  error?: string;
  blockedBy?: unknown[];
  currentDept?: string;
  cardDept?: string;
};
export type BatchItem = ScanCall & {
  key: string;
  poId: string;
  /** The piece. A list saved by an older version has everything in here. */
  label: string;
  /** Product, size and order number. */
  sub?: string;
  /** Scanned without a punch today. */
  notIn?: boolean;
  answer?: BatchAnswer;
  queued?: boolean;
};

const Remove = ({ t, onClick }: { t: T; onClick: () => void }) => (
  <button type="button" onClick={onClick} className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center text-[#8A8680]" aria-label={t("common.cancel")}>
    <X className="h-5 w-5" />
  </button>
);

export function BatchCard({
  t, items, sending, error, onComplete, onMore, onRemove, onClose,
}: {
  t: T;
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
    <div className="space-y-3 rounded-xl border border-[#D8D2CC] bg-white p-4">
      {tried && <p className="text-lg font-bold leading-relaxed">{fill(t("scan.batchResult"), { ok: items.length - open, no: open })}</p>}
      {tried && items.some((x) => x.notIn) && <NotClockedIn t={t} />}
      {error && <p className="text-base leading-relaxed text-[#9A3A2D]">{workerError(t, error, t("scan.notSavedTitle"))}</p>}
      <ul className="divide-y divide-[#EFEAE5]">
        {items.map((x) => {
          const said = x.answer && lineNotice(t, x.answer);
          return (
            <li key={x.key} className="flex items-start justify-between gap-2 py-2">
              <div className="min-w-0 break-words leading-relaxed">
                <p className="text-base font-bold">{x.label}</p>
                {x.sub && <p className="text-sm text-[#5A5550]">{x.sub}</p>}
                {said && (
                  <div className={`mt-1 text-base ${said.tone === "ok" ? "text-[#2A6B4A]" : "rounded-lg bg-[#FAEFCB] px-3 py-2 text-[#5E420C]"}`}>
                    <p className="font-bold">{said.title}</p>
                    {said.lines.map((line) => <p key={line}>{line}</p>)}
                  </div>
                )}
              </div>
              {!x.answer?.ok && !sending && <Remove t={t} onClick={() => onRemove(x.key)} />}
            </li>
          );
        })}
      </ul>
      {open > 0 && (
        <button type="button" disabled={sending} onClick={onComplete} className="min-h-14 w-full rounded-xl bg-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed text-white active:bg-[#2F4E58] disabled:opacity-60">
          {sending ? t("scan.batchSaving") : `${t("scan.complete")} (${open})`}
        </button>
      )}
      <div className="flex gap-2">
        <button type="button" disabled={sending} onClick={onMore} className="min-h-11 flex-1 rounded-lg border border-[#D8D2CC] px-2 py-1 text-base font-semibold leading-relaxed disabled:opacity-60">
          {t("scan.scanNext")}
        </button>
        <button type="button" disabled={sending} onClick={onClose} className="min-h-11 flex-1 rounded-lg border border-[#D8D2CC] px-2 py-1 text-base font-semibold leading-relaxed text-[#5A5550] disabled:opacity-60">
          {t("scan.batchClear")}
        </button>
      </div>
    </div>
  );
}

/** What a saved sticker is called: its order number, the number that was typed, or its place in the list. */
function stickerName(t: T, raw: string, i: number): string {
  const po = /[?&]po=([^&#]+)/.exec(raw)?.[1];
  try {
    if (po) return decodeURIComponent(po);
  } catch {
    /* a broken code: its place in the list */
  }
  return /^[\w -]{1,24}$/.test(raw) ? raw : fill(t("scan.batchSticker"), { n: i + 1 });
}

/** Stickers read while the line was down, and those that need a person. */
export function WaitingCard({
  t, items, onOpen, onRemove,
}: {
  t: T;
  items: { raw: string; note?: string }[];
  onOpen: (raw: string) => void;
  onRemove: (raw: string) => void;
}) {
  return (
    <div className="space-y-1 rounded-xl border border-[#D8D2CC] bg-white p-4 leading-relaxed">
      <p className="text-base font-bold">{t(items.some((w) => !w.note) ? "scan.batchNotSent" : "scan.batchNotIn")}</p>
      <ul className="divide-y divide-[#EFEAE5]">
        {items.map((w, i) => (
          <li key={w.raw} className="flex items-center justify-between gap-2">
            <button type="button" onClick={() => onOpen(w.raw)} className="min-h-11 min-w-0 flex-1 break-words py-2 text-left text-base">
              {stickerName(t, w.raw, i)}
              {w.note && <span className="block whitespace-pre-line text-sm font-semibold text-[#9A3A2D]">{w.note}</span>}
            </button>
            <Remove t={t} onClick={() => onRemove(w.raw)} />
          </li>
        ))}
      </ul>
    </div>
  );
}
