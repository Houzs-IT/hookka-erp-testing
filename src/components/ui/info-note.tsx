import { useState } from "react";

// A sentence a person needs now and then, behind a small "i" next to the thing it explains.
export function InfoNote({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="inline-flex flex-wrap items-center gap-2 align-middle">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#D8D2CB] text-xs font-bold italic text-[#6B5C32]"
      >
        i
      </button>
      {open && <span role="note" className="text-xs font-normal normal-case text-[#6B7280]">{children}</span>}
    </span>
  );
}
