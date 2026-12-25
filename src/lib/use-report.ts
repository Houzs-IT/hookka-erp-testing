// The report for the choice on screen, with the choice the figures belong to
// kept beside them (report-loader.ts does the asking).
import { useCallback, useEffect, useRef, useState } from "react";
import { loadReport } from "./report-loader";

export type Report<T, Tag> = {
  /** The last figures received — maybe for an earlier choice: check `current`. */
  data: T | null;
  /** The choice `data` belongs to. */
  tag: Tag | null;
  /** True when `data` answers the choice being asked for now. */
  current: boolean;
  error: string | null;
  slow: boolean;
  updating: boolean;
  behind: boolean;
  /** When the server built the figures, when it answered from a stored copy. */
  builtAt: string | null;
  reload: () => void;
};

export function useReport<T, Tag = null>(url: string, tag: Tag = null as Tag, onData?: (data: T) => void): Report<T, Tag> {
  const [round, setRound] = useState(0);
  const key = `${round} ${url}`;
  const [shown, setShown] = useState<{ key: string; data: T; tag: Tag; builtAt: string | null; updating: boolean; behind: boolean } | null>(null);
  const [status, setStatus] = useState<{ key: string; error: string | null; slow: boolean } | null>(null);
  const tagRef = useRef(tag);
  const onDataRef = useRef(onData);
  useEffect(() => { tagRef.current = tag; onDataRef.current = onData; });
  useEffect(() => {
    const asked = tagRef.current;
    return loadReport<T>(url, (e) => {
      if (e.type === "slow") setStatus({ key, error: null, slow: true });
      else if (e.type === "error") setStatus({ key, error: e.message, slow: false });
      else {
        setStatus({ key, error: null, slow: false });
        setShown({ key, data: e.data, tag: asked, builtAt: e.builtAt, updating: e.updating, behind: e.behind });
        onDataRef.current?.(e.data);
      }
    });
  }, [key, url]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  const current = shown?.key === key;
  const now = status?.key === key ? status : null;
  return {
    data: shown?.data ?? null,
    tag: shown?.tag ?? null,
    current,
    error: now?.error ?? null,
    slow: !!now?.slow,
    updating: current && !now?.error && !!shown?.updating,
    behind: current && !now?.error && !!shown?.behind,
    builtAt: shown?.builtAt ?? null,
    reload,
  };
}
