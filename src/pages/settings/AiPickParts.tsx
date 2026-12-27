// The parts around ticked rows on Settings › AI Connector: a row's box, the "Select all" line, and the bar with
// what can be done to the ticked ones, each asked once in the ERP's own confirm (ai-pick.ts keeps the ticks).
import type { ReactNode } from "react";
import { BulkActionBar } from "@/components/ui/bulk-action-bar";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import type { Pick } from "./ai-pick";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const BOX = `h-4 w-4 shrink-0 cursor-pointer accent-[#6B5C32] ${FOCUS}`;
const LINK = `min-h-10 rounded-md px-2 text-[13px] font-semibold text-[#6B5C32] underline ${FOCUS}`;

/** The box of one row; nothing while the list is not being ticked. */
export function PickBox({ pick, id, name, busy }: { pick: Pick; id: string; name: string; busy: boolean }) {
  if (!pick.on || !pick.shown.includes(id)) return null;
  return <input type="checkbox" checked={pick.picked.has(id)} disabled={busy} onChange={() => pick.toggle(id)} aria-label={`Select: ${name}`} className={BOX} />;
}

export function PickAllBox({ pick, busy, label }: { pick: Pick; busy: boolean; label?: string }) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      checked={pick.box === "all"}
      ref={(el) => {
        if (el) el.indeterminate = pick.box === "some";
      }}
      disabled={busy}
      onChange={pick.toggleAll}
      className={BOX}
    />
  );
}

/** "Select all (n)" over a list; on a phone it is "Select" until that is pressed. */
export function PickAllLine({ pick, busy, what = "" }: { pick: Pick; busy: boolean; what?: string }) {
  if (!pick.offer) return null;
  if (!pick.on) {
    return (
      <div className="flex justify-end border-t border-[#EFEBE2] px-4 py-0.5">
        <button type="button" className={LINK} onClick={() => pick.select(true)}>
          Select
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 border-t border-[#EFEBE2] bg-[#FAF8F3] px-4 py-1 text-xs text-[#4D4224]">
      <label className="flex min-h-7 cursor-pointer items-center gap-2.5 font-semibold">
        <PickAllBox pick={pick} busy={busy} />
        Select all{what} ({pick.shown.length})
        {pick.picked.size > 0 && <span className="font-normal text-[#5A5550]">· {pick.picked.size} selected</span>}
      </label>
      {pick.phone && (
        <button type="button" className={LINK} onClick={() => pick.select(false)}>
          Stop selecting
        </button>
      )}
    </div>
  );
}

export type Ask = { title: string; lines?: string[]; notes?: string[]; yes: string; danger?: boolean };
/** `run` answers false when nothing was saved: the ticks then stay for another try. */
export type PickAction = { label: string; off?: boolean; ask: () => Ask; run: () => Promise<boolean> };

function AskBody({ ask }: { ask: Ask }): ReactNode {
  return (
    <>
      {ask.lines?.length ? (
        <ul className="mb-2 max-h-[40vh] list-disc overflow-auto pl-5">
          {ask.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      ) : null}
      {(ask.notes ?? []).map((n) => (
        <p key={n}>{n}</p>
      ))}
    </>
  );
}

/** The bar for the ticked rows: every action asks first, naming how many and what happens. */
export function PickBar({ pick, noun, busy, actions }: { pick: Pick; noun: string; busy: boolean; actions: PickAction[] }) {
  const { confirm } = useConfirm();
  const press = async (a: PickAction) => {
    const ask = a.ask();
    if (!(await confirm({ title: ask.title, message: <AskBody ask={ask} />, confirmLabel: ask.yes, cancelLabel: "Cancel", danger: ask.danger }))) return;
    if (await a.run()) pick.clear();
  };
  return (
    <BulkActionBar
      selectedCount={pick.picked.size}
      onClear={pick.clear}
      noun={noun}
      actions={actions.map((a) => (
        <Button key={a.label} variant="ghost" size="sm" disabled={busy || a.off} className="text-white hover:bg-white/10" onClick={() => void press(a)}>
          {a.label}
        </Button>
      ))}
    />
  );
}
