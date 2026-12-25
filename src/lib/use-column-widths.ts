// Remembered, draggable column widths for a plain <table>; the drag handle is
// components/ui/resizable-columns.tsx.
import { useCallback, useState } from "react";
import { saveLocal } from "./local-store";

const MIN = 32;

function load(key: string, defaults: Record<string, number>): Record<string, number> {
  try {
    const saved = JSON.parse(window.localStorage.getItem(key) || "{}") as Record<string, unknown>;
    const out = { ...defaults };
    for (const k of Object.keys(defaults)) if (typeof saved[k] === "number" && (saved[k] as number) >= MIN) out[k] = saved[k] as number;
    return out;
  } catch {
    return { ...defaults };
  }
}

export function useColumnWidths(storageKey: string, defaults: Record<string, number>) {
  const [widths, setWidths] = useState(() => load(storageKey, defaults));
  const save = useCallback(
    (next: Record<string, number>) => {
      try {
        saveLocal(storageKey, JSON.stringify(next));
      } catch {
        /* private mode: the widths just are not remembered */
      }
    },
    [storageKey],
  );
  const startResize = useCallback(
    (column: string, startX: number) => {
      const from = widths[column];
      let latest = widths;
      const move = (e: PointerEvent) => {
        latest = { ...latest, [column]: Math.max(MIN, Math.round(from + e.clientX - startX)) };
        setWidths(latest);
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        save(latest);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    },
    [widths, save],
  );
  const resetColumn = useCallback(
    (column: string) => {
      setWidths((prev) => {
        const next = { ...prev, [column]: defaults[column] };
        save(next);
        return next;
      });
    },
    [defaults, save],
  );
  return { widths, startResize, resetColumn };
}
