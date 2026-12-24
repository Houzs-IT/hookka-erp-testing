// Star and read / unread on a mail list show at once and go back when the
// server refuses. Used by the desktop and the phone list.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type MailFlags = { starred?: boolean; unread?: boolean };
type Mark = { flags: MailFlags; click: number; doneOn?: unknown };
export type Marks = Readonly<Record<string, Mark>>;

/** Rows with the marks on top. `list` is the answer the first page came from; rows from "Load more" pass null. */
export function withMarks<T extends { id: string; starred?: boolean; unread?: boolean }>(rows: T[], marks: Marks, list: unknown): T[] {
  return rows.map((t) => {
    const m = marks[t.id];
    // Saved, and a newer answer is here: the server's own value counts again.
    if (!m || (list !== null && m.doneOn !== undefined && m.doneOn !== list)) return t;
    return { ...t, ...m.flags };
  });
}

export function settleMark(marks: Marks, id: string, click: number, ok: boolean, list: unknown): Marks {
  const m = marks[id];
  if (!m || m.click !== click) return marks; // clicked again since: the later click decides
  if (ok) return { ...marks, [id]: { ...m, doneOn: list ?? {} } };
  const rest = { ...marks };
  delete rest[id];
  return rest;
}

export function useMailFlags<T extends { id: string; starred?: boolean; unread?: boolean }>(first: T[] | null | undefined, more: T[]) {
  const [marks, setMarks] = useState<Marks>({});
  const clicks = useRef(0);
  const list = useRef<unknown>(first);
  useEffect(() => {
    list.current = first;
  }, [first]);
  const rows = useMemo(
    () => (first ? [...withMarks(first, marks, first), ...withMarks(more, marks, null)] : first),
    [first, more, marks],
  );
  /** Show it, send it, take it back when refused. Resolves to the save's answer. */
  const setFlags = useCallback(async (id: string, flags: MailFlags, save: () => Promise<boolean>) => {
    const click = ++clicks.current;
    setMarks((m) => ({ ...m, [id]: { flags: { ...(m[id]?.doneOn === undefined ? m[id]?.flags : {}), ...flags }, click } }));
    const ok = await save();
    setMarks((m) => settleMark(m, id, click, ok, list.current));
    return ok;
  }, []);
  /** Opening a conversation reads it on the server. */
  const opened = useCallback((id: string) => {
    const click = ++clicks.current;
    setMarks((m) => ({ ...m, [id]: { flags: { unread: false }, click, doneOn: list.current ?? {} } }));
  }, []);
  return { rows, setFlags, opened };
}
