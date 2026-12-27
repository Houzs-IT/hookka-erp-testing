// Ticking several cards on a phone screen (AI approvals, owner 27 Dec 2026): the "Select" button, "Select all" and
// a card's own box. pages/settings/ai-pick.ts keeps the ticks.
import type { ReactNode } from "react";
import type { Pick } from "@/pages/settings/ai-pick";
import { M } from "../theme";
import { ResponsiveActionDock } from "./ResponsiveActionDock";

/** Stays above the bottom tabs while ticking, however long the list: Select all, then what to do with the ticked ones. */
export function PickFrame({ children }: { children: ReactNode }) {
  return (
    <ResponsiveActionDock phoneBottom={58}>
      <div style={{ pointerEvents: "auto", flex: 1, maxWidth: 560, margin: "0 12px", background: M.card, border: "1px solid #EADFC2", borderRadius: 12, padding: 12, boxShadow: "0 4px 16px rgba(31, 29, 27, 0.16)", display: "flex", flexDirection: "column", gap: 10 }}>{children}</div>
    </ResponsiveActionDock>
  );
}

/** At the end of a list: room to scroll its last card out from under the frame. */
export function PickRoom() {
  return <div aria-hidden="true" style={{ height: 130 }} />;
}

/** "Select" beside a heading, when there are two or more to tick; then "Stop selecting". */
export function SelectButton({ pick }: { pick: Pick }) {
  if (!pick.offer) return null;
  return (
    <button type="button" onClick={() => pick.select(!pick.on)} style={{ flexShrink: 0, height: 40, padding: "0 14px", borderRadius: 10, border: "1px solid #D9D4C7", background: "#fff", color: "#6B5C32", fontFamily: "inherit", fontSize: 14, fontWeight: 600 }}>
      {pick.on ? "Stop selecting" : "Select"}
    </button>
  );
}

export function PickAll({ pick, busy }: { pick: Pick; busy: boolean }) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 15, fontWeight: 600, color: M.raisin, minHeight: 32 }}>
      <input
        type="checkbox"
        checked={pick.box === "all"}
        ref={(el) => {
          if (el) el.indeterminate = pick.box === "some";
        }}
        disabled={busy}
        onChange={pick.toggleAll}
        style={{ width: 22, height: 22, accentColor: "#6B5C32" }}
      />
      Select all ({pick.shown.length}){pick.picked.size > 0 ? ` · ${pick.picked.size} selected` : ""}
    </label>
  );
}

/** The whole corner takes the finger, not only the box. */
export function RowTick({ name, checked, busy, onSelect }: { name: string; checked: boolean; busy: boolean; onSelect: () => void }) {
  return (
    <label style={{ margin: "-10px -8px -10px -12px", padding: "11px 8px 10px 12px", flexShrink: 0 }}>
      <input type="checkbox" checked={checked} disabled={busy} onChange={onSelect} aria-label={`Select: ${name}`} style={{ width: 20, height: 20, accentColor: "#6B5C32" }} />
    </label>
  );
}
