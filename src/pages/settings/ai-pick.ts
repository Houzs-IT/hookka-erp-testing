// Ticks on the lists of Settings › AI Connector (owner 27 Dec 2026: several at once everywhere). On a computer they
// always show; on a phone after "Select", as on every list there (pages/m/lib/use-phone-page.ts).
import { useState } from "react";
import { pruneSelection, selectAllState, toggleOne, toggleShown } from "@/lib/ai-approval-select";
import { onPhonePage } from "@/lib/phone-page";

export type Pick = {
  /** What Select all ticks: every row now in the list. */
  shown: readonly string[];
  /** Two or more rows: ticking makes sense. */
  offer: boolean;
  /** The boxes are on screen. */
  on: boolean;
  picked: ReadonlySet<string>;
  box: "all" | "some" | "none";
  phone: boolean;
  select: (on: boolean) => void;
  toggle: (id: string) => void;
  toggleAll: () => void;
  clear: () => void;
};

/**
 * One set of ticks for the lists of a page: ticking in another list starts anew, so the bar of actions always
 * speaks of one kind of thing. `all`: rows that keep their tick while a search hides them. `table`: the phone
 * frame shows and hides the ticks of a table itself. `afterSelect`: always as on a phone (the /m screens).
 */
export function usePicks(afterSelect = false): (list: string, shown: readonly string[], more?: { all?: readonly string[]; table?: boolean }) => Pick {
  const [phone] = useState(() => afterSelect || onPhonePage());
  const [selecting, setSelecting] = useState("");
  const [ticks, setTicks] = useState<{ list: string; ids: ReadonlySet<string> }>({ list: "", ids: new Set() });
  return (list, shown, { all = shown, table = false } = {}) => {
    const offer = all.length > 1;
    const on = offer && (table || !phone || selecting === list);
    const picked = pruneSelection(on && ticks.list === list ? ticks.ids : new Set<string>(), all);
    const set = (ids: ReadonlySet<string>) => setTicks({ list, ids });
    return {
      shown,
      offer,
      on,
      picked,
      box: selectAllState(picked, shown),
      phone,
      select: (yes) => {
        setSelecting(yes ? list : "");
        set(new Set());
      },
      toggle: (id) => set(toggleOne(picked, id)),
      toggleAll: () => set(toggleShown(picked, shown)),
      clear: () => set(new Set()),
    };
  };
}
