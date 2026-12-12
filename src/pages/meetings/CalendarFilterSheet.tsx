import type { ReactNode } from "react";
import { X } from "lucide-react";

// The hub drags this sheet with the motion library, which Hookka does not ship: here it slides up
// with the meetings.css keyframes and closes from the backdrop, the X or Escape (index.tsx).

type CalendarFilterSheetProps = {
  isShown: boolean;
  onClose: () => void;
  query: string;
  onQueryChange: (value: string) => void;
  children: ReactNode;
};

export function CalendarFilterSheet({ isShown, onClose, query, onQueryChange, children }: CalendarFilterSheetProps) {
  if (!isShown) return null;
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 motion-safe:animate-[sheet-fade-in_200ms_ease-out] lg:hidden" onClick={onClose} />
      <aside aria-label="Calendar filters"
        className="fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col gap-3.5 overflow-auto overscroll-contain rounded-t-2xl bg-white p-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl motion-safe:animate-[sheet-in_320ms_cubic-bezier(0.32,0.72,0,1)] lg:!hidden">
        <div className="-mx-4 flex flex-col px-4">
          <span className="mx-auto mb-1 h-1 w-10 rounded-full bg-border" aria-hidden="true" />
          <div className="flex items-center justify-between">
            <h2 className="text-[16px] font-semibold text-raisin">Filters</h2>
            <button type="button" aria-label="Close filters" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-text-secondary hover:bg-stone-white" onClick={onClose}><X size={20} /></button>
          </div>
        </div>
        <input aria-label="Search meetings" placeholder="Search meetings" className="h-11 w-full flex-none rounded-full border border-border bg-stone-white px-4 text-[16px] sm:hidden" value={query} onChange={(event) => onQueryChange(event.target.value)} />
        {children}
      </aside>
    </>
  );
}
