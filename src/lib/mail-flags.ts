// Star and read / unread on a mail list show at once and go back when the
// server refuses. Used by the desktop and the phone list.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type MailFlags = { starred?: boolean; unread?: boolean };
type Flag = keyof MailFlags;
type Saved = { value: boolean; click: number; doneOn: unknown };
type Mark = { value: boolean; click: number; doneOn?: unknown; saved?: Saved };
/** One mark per conversation and flag: a star and a read never wipe each other. */
export type Marks = Readonly<Record<string, Partial<Record<Flag, Mark>>>>;

const FLAGS: Flag[] = ["starred", "unread"];

/** Rows with the marks on top. `list` is the answer the first page came from; rows from "Load more" pass null. */
export function withMarks<T extends { id: string; starred?: boolean; unread?: boolean }>(rows: T[], marks: Marks, list: unknown): T[] {
  return rows.map((t) => {
    const on: MailFlags = {};
    for (const flag of FLAGS) {
      const m = marks[t.id]?.[flag];
      // Saved, and a newer answer is here: the server's own value counts again.
      if (m && !(list !== null && m.doneOn !== undefined && m.doneOn !== list)) on[flag] = m.value;
    }
    return { ...t, ...on };
  });
}

/** A new mark. It keeps the last saved one, to go back to when this one is refused. */
export function addMark(marks: Marks, id: string, flag: Flag, value: boolean, click: number, doneOn?: unknown): Marks {
  const old = marks[id]?.[flag];
  const saved = old?.doneOn !== undefined ? { value: old.value, click: old.click, doneOn: old.doneOn } : old?.saved;
  return { ...marks, [id]: { ...marks[id], [flag]: { value, click, doneOn, saved } } };
}

export function settleMark(marks: Marks, id: string, flag: Flag, click: number, value: boolean, ok: boolean, list: unknown): Marks {
  const m = marks[id]?.[flag];
  const done: Saved = { value, click, doneOn: list ?? {} };
  let next: Mark | undefined;
  if (m?.click === click) next = ok ? done : m.saved;
  else if (!ok) return marks; // clicked again since: the later click decides
  else if (!m || m.click < click) next = done; // a later click was refused first
  else if (m.doneOn === undefined) next = { ...m, saved: done };
  else return marks;
  return { ...marks, [id]: { ...marks[id], [flag]: next } };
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
    const set = Object.entries(flags) as [Flag, boolean][];
    setMarks((m) => set.reduce((acc, [flag, value]) => addMark(acc, id, flag, value, click), m));
    const ok = await save();
    setMarks((m) => set.reduce((acc, [flag, value]) => settleMark(acc, id, flag, click, value, ok, list.current), m));
    return ok;
  }, []);
  /** Opening a conversation reads it on the server. */
  const opened = useCallback((id: string) => {
    const click = ++clicks.current;
    setMarks((m) => addMark(m, id, "unread", false, click, list.current ?? {}));
  }, []);
  return { rows, setFlags, opened };
}
