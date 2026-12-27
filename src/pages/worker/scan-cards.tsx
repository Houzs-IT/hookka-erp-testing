// The one card on the Scan screen: what was found, what is done, or why a scan
// does not count yet (owner 2026-12-26: plain words, less on the screen). Every
// card reads the same way: a title, one or two sentences, ONE big button.
import { useState, type ReactNode } from "react";
import { AlertTriangle, Camera, CheckCircle2, ChevronRight, Info, Lock } from "lucide-react";
import { useTimeout } from "@/lib/scheduler";
import { OTHER_PREFIX, UNLOCK_REASONS, UNLOCK_REASON_MIN, type SequenceLockRefusal } from "@/lib/sequence-unlock";
import { deptLabel, statusLabel } from "@/lib/status-labels";
import { BlockedParts } from "./blocked-parts";
import { oneScanFinishes } from "./scan-call";
import { fill } from "@/lib/scan/rack-said";
import { blockedDepts, pieceNote, type Notice } from "./scan-notices";
import { wipNameFor, type ScanHit, type T, type WipOption } from "./scan-types";

export type Act = { label: string; onClick: () => void; camera?: boolean; busy?: boolean };

const SKIN = {
  plain: { box: "border-[#D8D2CC] bg-white text-[#1F1D1B]", main: "bg-[#3E6570] text-white active:bg-[#2F4E58]", second: "text-[#5A5550]" },
  wait: { box: "border-[#E8D9A8] bg-[#FAEFCB] text-[#5E420C]", main: "bg-[#7A5610] text-white active:bg-[#5E420C]", second: "text-[#5E420C]" },
  stop: { box: "border-[#F5C5BF] bg-[#FDF6F4] text-[#9A3A2D]", main: "bg-[#3E6570] text-white active:bg-[#2F4E58]", second: "text-[#9A3A2D]" },
  ok: { box: "border-[#7A5B1A] bg-[#7A5B1A] text-white", main: "bg-white text-[#1F1D1B] active:bg-white/80", second: "text-white" },
  sent: { box: "border-[#6B5C32] bg-[#6B5C32] text-white", main: "bg-white text-[#1F1D1B] active:bg-white/80", second: "text-white" },
  done: { box: "border-[#3E6570] bg-[#3E6570] text-white", main: "bg-white text-[#1F1D1B] active:bg-white/80", second: "text-white" },
  dept: { box: "border-[#BFD9C8] bg-[#F1F7F3] text-[#2A6B4A]", main: "bg-[#3E6570] text-white active:bg-[#2F4E58]", second: "text-[#2A6B4A]" },
};

// Burmese stacks its letters, so nothing here has a fixed height.
function Card({ skin, role, icon, title, main, second, children }: {
  skin: keyof typeof SKIN;
  role?: "alert" | "status";
  icon?: ReactNode;
  title?: string;
  main?: Act;
  second?: Act;
  children?: ReactNode;
}) {
  const look = SKIN[skin];
  return (
    <section role={role} className={`rounded-xl border p-4 ${look.box}`}>
      {title && (
        <h2 className="flex items-start gap-2.5 text-xl font-bold leading-relaxed">
          {icon && <span className="mt-0.5 shrink-0 [&>svg]:h-7 [&>svg]:w-7">{icon}</span>}
          <span className="min-w-0 break-words text-balance">{title}</span>
        </h2>
      )}
      <div className="mt-2 space-y-2 break-words text-pretty text-base leading-relaxed empty:hidden">{children}</div>
      {main && (
        <button type="button" data-main disabled={main.busy} onClick={main.onClick} className={`mt-4 flex min-h-14 w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-lg font-bold leading-relaxed disabled:opacity-60 ${look.main}`}>
          {main.camera && <Camera className="h-6 w-6 shrink-0" />}
          {main.label}
        </button>
      )}
      {second && (
        <button type="button" disabled={second.busy} onClick={second.onClick} className={`mt-1 min-h-11 w-full px-4 py-2 text-base font-semibold leading-relaxed disabled:opacity-60 ${look.second}`}>
          {second.label}
        </button>
      )}
    </section>
  );
}

/** Somebody who forgot to punch in finds out here, not on pay day. */
export const NotClockedIn = ({ t }: { t: T }) => (
  <p className="rounded-lg bg-[#FAEFCB] px-3 py-2 text-sm text-[#5E420C]">{t("scan.notClockedIn")}</p>
);

/** Which piece it is about, under the words of a card. */
const Which = ({ hit }: { hit: ScanHit }) => (
  <p className="text-sm opacity-90">
    <b className="text-base">{wipNameFor(hit.jobCard, hit.order)}</b>
    <span className="block">{hit.order.poNo} · {deptLabel(hit.jobCard.departmentCode)}</span>
  </p>
);

// ---------- found ----------

/** The sticker was read: check the piece, then Complete. */
export function LookupCard({ t, hit, busy, onComplete, onCancel, children }: {
  t: T;
  hit: ScanHit;
  busy: boolean;
  onComplete: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const { order, jobCard, piece, outsource } = hit;
  const slot = piece ? jobCard.piecePics?.find((p) => p.pieceNo === piece.pieceNo) : jobCard;
  const names = [slot?.pic1Name, slot?.pic2Name].filter(Boolean).join(" + ");
  return (
    <Card
      skin="plain"
      main={{ label: busy ? t("scan.oneMoment") : t("scan.complete"), onClick: onComplete, busy }}
      second={{ label: t("common.cancel"), onClick: onCancel, busy }}
    >
      <p className="inline-block rounded-md bg-[#F0ECE9] px-2.5 py-1 text-base font-bold">{deptLabel(jobCard.departmentCode)}</p>
      <p className="text-2xl font-bold leading-snug">{wipNameFor(jobCard, order)}</p>
      <p className="text-[#5A5550]">
        {[order.productCode, order.sizeLabel, order.fabricCode].filter(Boolean).join(" · ")}
        <span className="block">
          {order.poNo}
          {jobCard.estMinutes > 0 && ` · ${fill(t("scan.minutes"), { n: jobCard.estMinutes })}`}
        </span>
      </p>
      {names && <p className="text-[#5A5550]">{fill(t("scan.completedBy"), { who: names })}</p>}
      {piece && piece.totalPieces > 1 && (
        <p className="font-semibold text-[#6B5C32]">{pieceNote(t, piece, jobCard.departmentCode, outsource)}</p>
      )}
      {children}
    </Card>
  );
}

// A status with no translation shows its English words, never the key.
function jobCardStatusText(t: T, status: string): string {
  const key = `jc.status.${status}`;
  const text = t(key);
  return text === key ? statusLabel("Job Card", status) : text;
}

/** One number, several pieces: the worker taps the one they made. */
export function ChoiceCard({ t, options, onPick, onCancel }: {
  t: T;
  options: WipOption[];
  onPick: (option: WipOption) => void;
  onCancel: () => void;
}) {
  return (
    <Card skin="plain" title={t("scan.pickOneWip")} second={{ label: t("common.cancel"), onClick: onCancel }}>
      {options.map((o) => (
        <button key={`${o.order.id}:${o.jobCard.id}`} type="button" onClick={() => onPick(o)} className="flex min-h-14 w-full items-center gap-3 rounded-lg border border-[#D8D2CC] px-3 py-2 text-left active:bg-[#F0ECE9]">
          <span className="min-w-0 flex-1">
            <b className="block text-lg leading-snug">{wipNameFor(o.jobCard, o.order)}</b>
            <span className="block text-sm text-[#5A5550]">
              {[deptLabel(o.jobCard.departmentCode), jobCardStatusText(t, o.jobCard.status)].join(" · ")}
            </span>
            <span className="block text-sm text-[#8A8680]">
              {[o.order.poNo, o.order.productCode, o.order.sizeLabel].filter(Boolean).join(" · ")}
            </span>
          </span>
          <ChevronRight className="h-5 w-5 shrink-0 text-[#8A8680]" />
        </button>
      ))}
    </Card>
  );
}

// ---------- done ----------

export function SuccessCard({ t, hit, by, pending, main, onClose, children }: {
  t: T;
  hit: ScanHit;
  by: string[];
  /** Outsource work: the office still has to receive it. */
  pending?: boolean;
  main: Act;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { jobCard, piece, wholeCard, outsource } = hit;
  const pieces = wholeCard
    ? (jobCard.wipQty ?? 1)
    : piece && oneScanFinishes(jobCard.departmentCode, outsource) ? piece.totalPieces : 1;
  return (
    <Card
      skin={pending ? "sent" : "done"}
      role="status"
      icon={<CheckCircle2 />}
      title={pending ? t("scan.sentForApproval") : `${t("scan.completed")} ✓`}
      main={main}
      second={{ label: t("common.close"), onClick: onClose }}
    >
      {pending && <p>{t("scan.waitingApproval")}</p>}
      <Which hit={hit} />
      {by.length > 0 && <p className="font-semibold">{fill(t("scan.completedBy"), { who: by.join(" + ") })}</p>}
      {!pending && pieces > 1 && <p>{fill(t("scan.oneScanDone"), { n: pieces })}</p>}
      {hit.notIn && <NotClockedIn t={t} />}
      {children}
    </Card>
  );
}

// ---------- does not count, or not yet ----------

/** One of the situations of scan-notices.ts. */
export function NoticeCard({ t, notice, hit, main, onClose, children }: {
  t: T;
  notice: Notice;
  hit?: ScanHit;
  main: Act;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Card
      skin={notice.tone}
      role={notice.tone === "ok" ? "status" : "alert"}
      icon={notice.tone === "ok" ? <CheckCircle2 /> : notice.tone === "stop" ? <AlertTriangle /> : <Info />}
      title={notice.title}
      main={main}
      second={{ label: t("common.close"), onClick: onClose }}
    >
      {notice.lines.map((line) => <p key={line}>{line}</p>)}
      {hit && <Which hit={hit} />}
      {children}
    </Card>
  );
}

/**
 * An earlier step is not scanned yet (owner 2026-09-06, 2026-12-26). Amber, not
 * red: nothing went wrong, it is not this bench's turn. It names the piece, the
 * department that still has to scan it, and what to do about it.
 */
export function LockedCard({ t, refusal, hit, again, busy, next, onRetry }: {
  t: T;
  refusal: SequenceLockRefusal;
  hit: ScanHit;
  /** Checked a second time, and still locked. */
  again?: boolean;
  busy: boolean;
  next: Act;
  onRetry: (reason?: string) => void;
}) {
  return (
    <Card
      skin="wait"
      role="alert"
      icon={<Lock />}
      title={t("scan.blockedTitle")}
      main={{ label: busy ? t("scan.oneMoment") : t("scan.checkAgain"), onClick: () => onRetry(), busy }}
      second={{ ...next, busy }}
    >
      <p>{t("scan.blockedFinishFirst")}</p>
      <BlockedParts refusal={refusal} />
      {again && <p role="status" className="rounded-lg bg-[#7A5610] px-3 py-2 font-semibold text-white">{t("scan.checkedStill")}</p>}
      <p className="text-lg font-bold">
        {fill(t("scan.blockedTell"), { depts: blockedDepts(refusal) })} {t("scan.blockedThen")}
      </p>
      {refusal.canSelfUnlock
        ? <SelfUnlock t={t} busy={busy} onUnlock={onRetry} />
        : <p className="text-sm">{t("scan.blockedAskSupervisor")}</p>}
      <div className="border-t border-[#E8D9A8] pt-2"><Which hit={hit} /></div>
    </Card>
  );
}

const UNLOCK_REASON_KEYS = [
  "scan.unlockReasonNotRecorded",
  "scan.unlockReasonNotApplicable",
  "scan.unlockReasonUrgent",
  "scan.unlockReasonOther",
];

/** Only where the server lets the floor release a step itself. Two taps on
 *  purpose, and every release is recorded with its reason. */
function SelfUnlock({ t, busy, onUnlock }: { t: T; busy: boolean; onUnlock: (reason: string) => void }) {
  const [reason, setReason] = useState<string>(UNLOCK_REASONS[0]);
  const [other, setOther] = useState("");
  const [armed, setArmed] = useState(false);
  const said = other.trim();
  const field = "mt-1 min-h-12 w-full rounded-lg border border-[#E8D9A8] bg-white px-3 text-base text-[#1F1D1B]";
  return (
    <div>
      <label className="block text-sm">
        {t("scan.unlockWhy")}
        <select value={reason} onChange={(e) => setReason(e.target.value)} className={field}>
          {UNLOCK_REASONS.map((r, i) => (
            <option key={r} value={r}>{t(UNLOCK_REASON_KEYS[i] ?? "scan.unlockReasonOther")}</option>
          ))}
        </select>
      </label>
      {reason === "Other" && (
        <input type="text" maxLength={200} value={other} onChange={(e) => setOther(e.target.value)} placeholder={t("scan.unlockSayWhat")} aria-label={t("scan.unlockSayWhat")} className={field} />
      )}
      <button
        type="button"
        disabled={busy || (reason === "Other" && said.length < UNLOCK_REASON_MIN)}
        onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          onUnlock(reason === "Other" ? `${OTHER_PREFIX}${said}` : reason);
        }}
        className="mt-2 min-h-12 w-full rounded-lg border-2 border-[#7A5610] px-4 py-2 text-base font-semibold leading-relaxed disabled:opacity-50"
      >
        {armed ? t("scan.unlockConfirm") : t("scan.unlockAndComplete")}
      </button>
    </div>
  );
}

// ---------- in between ----------

/** The server is being asked. `still` = the last picture of the camera. */
export function MomentCard({ t, words, still, onCancel }: { t: T; words: string; still?: string; onCancel?: () => void }) {
  const [slow, setSlow] = useState(false);
  useTimeout(() => setSlow(true), 6000);
  return (
    <div role="status" className="overflow-hidden rounded-xl border border-[#D8D2CC] bg-white">
      {still && <img src={still} alt="" className="h-32 w-full object-cover opacity-60" />}
      <p className="flex items-center gap-3 px-4 pt-4 text-lg font-bold leading-relaxed">
        <span className="h-6 w-6 shrink-0 animate-spin rounded-full border-[3px] border-[#3E6570] border-t-transparent" />
        {words}
      </p>
      <p className="px-4 pb-3 text-base leading-relaxed text-[#5A5550]">{slow && t("scan.slowLine")}</p>
      {onCancel && (
        <button type="button" onClick={onCancel} className="min-h-11 w-full border-t border-[#EFEAE5] px-4 py-2 text-base font-semibold leading-relaxed text-[#5A5550]">
          {t("common.cancel")}
        </button>
      )}
    </div>
  );
}

/** A department QR was scanned: the hours count there from now on. */
export function DeptScanCard({ t, deptName, category, time, main, second }: {
  t: T;
  deptName: string;
  category: string | null;
  time: string;
  main: Act;
  second?: Act;
}) {
  const line = category ? ` · ${category.charAt(0)}${category.slice(1).toLowerCase()}` : "";
  return (
    <Card skin="dept" icon={<CheckCircle2 />} title={`${t("scan.deptScanOk")}: ${deptName}${line}${time ? ` · ${time}` : ""}`} main={main} second={second}>
      <p>{t("scan.deptScanHint")}</p>
    </Card>
  );
}
