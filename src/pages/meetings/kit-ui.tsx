// The components kit.ts hands the page files (kept apart so React fast refresh works).
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { Tabs } from "@/components/ui/tabs";

const cn = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export function RemovableChip({ label, removeLabel, onRemove, className }: { label: ReactNode; removeLabel: string; onRemove: () => void; className?: string }) {
  return (
    <span className={cn("inline-flex h-7 items-center gap-1 rounded-full bg-taupe-10 pl-2.5 pr-1 text-[12px] text-taupe-dark", className)}>
      {label}
      <button type="button" aria-label={removeLabel} className="tap inline-flex items-center justify-center rounded-full p-0.5" onClick={onRemove}><X size={13} /></button>
    </span>
  );
}

export function TabStrip<T extends string>(p: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode }[]; className?: string }) {
  return <Tabs tabs={p.options.map((o) => ({ key: o.value, label: o.label }))} value={p.value} onChange={p.onChange} className={p.className} />;
}

export function DateField(p: { value: string; onChange: (v: string) => void; fullWidth?: boolean; min?: string; "aria-label"?: string }) {
  return (
    <input
      type="date"
      aria-label={p["aria-label"]}
      min={p.min}
      value={p.value}
      onChange={(e) => p.onChange(e.target.value)}
      onClick={(e) => e.currentTarget.showPicker?.()}
      className={cn("tap rounded-md border border-border bg-white text-[13px] text-raisin focus:border-taupe focus:outline-none focus:ring-2 focus:ring-taupe-20", p.fullWidth ? "h-8 w-full px-3" : "h-9 px-2")}
    />
  );
}
