// Type to search a long list (fabrics), pick one of it. The browser draws the
// list, so a table that scrolls does not cut it off. Only a value on the list
// is taken; anything else goes back to what was picked before.
import { useId, useState } from "react";

export function TypedPick({ value, options, onChange, label, className, disabled }: {
  value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; label: string; className?: string; disabled?: boolean;
}) {
  const id = useId();
  const [typed, setTyped] = useState<string | null>(null);
  const hit = (t: string) => options.find((o) => o.label.toLowerCase() === t.trim().toLowerCase());
  const leave = () => {
    if (typed === null) return;
    const left = options.filter((o) => o.label.toLowerCase().includes(typed.trim().toLowerCase()));
    const only = hit(typed) ?? (typed.trim() && left.length === 1 ? left[0] : undefined);
    if (only && only.value !== value) onChange(only.value);
    setTyped(null);
  };
  return (
    <>
      <input
        aria-label={label} list={id} disabled={disabled} autoComplete="off" className={className}
        placeholder={value ? options.find((o) => o.value === value)?.label ?? value : "Type to search"}
        value={typed ?? options.find((o) => o.value === value)?.label ?? ""}
        onFocus={() => setTyped("")}
        onBlur={leave}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); leave(); } }}
        onChange={(e) => {
          const o = hit(e.target.value);
          const picked = o && (e.nativeEvent as InputEvent).inputType !== "insertText" && (e.nativeEvent as InputEvent).inputType !== "deleteContentBackward";
          if (picked) { onChange(o.value); setTyped(null); } else setTyped(e.target.value);
        }}
      />
      <datalist id={id}>{options.map((o) => <option key={o.value} value={o.label} />)}</datalist>
    </>
  );
}
