// One changed field of an AI change on the phone: its name, then Before and After, each on its own line.
import { hasBefore, niceField, niceValue, pairDoc, plainDates, sentenceCase } from "@/lib/ai-approval-view";
import { M } from "../theme";

type Pair = { doc: string; field: string; before: string; after: string };

export function PhoneChange({ p, title, short }: { p: Pair; title: string; short: boolean }) {
  const read = (v: string) => {
    const t = plainDates(niceValue(v, short, p.field));
    return t.trim() === "" || t === "(empty)" ? "" : t;
  };
  const words = (v: string) => read(v) || <i style={{ color: M.ink }}>Empty</i>;
  const label = [short ? "" : pairDoc(p.doc, title), sentenceCase(niceField(p.field))].filter(Boolean).join(" · ");
  return (
    <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 10, rowGap: 1, fontSize: 13, color: M.ink, overflowWrap: "anywhere" }}>
      <div style={{ gridColumn: "1 / -1", fontSize: 12, fontWeight: 600, color: M.raisin }}>{label}</div>
      {hasBefore(p.before) && (
        <>
          <span>Before</span>
          <span style={read(p.before) ? { textDecoration: "line-through" } : undefined}>{words(p.before)}</span>
        </>
      )}
      <span>{hasBefore(p.before) ? "After" : "New"}</span>
      <b style={{ color: M.raisin }}>{words(p.after)}</b>
    </div>
  );
}
