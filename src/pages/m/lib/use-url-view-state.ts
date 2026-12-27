// ---------------------------------------------------------------------------
// useUrlViewState — a list screen's search / chip / filters that survive
// "open a document → Back" (BUG-2026-12-01-647).
//
// On the phone the list unmounts when a detail opens, so plain useState lost
// the search and filters on Back (Sales Orders and Delivery Orders). Desktop
// keeps them in the URL. This hook keeps the value in React state (so a screen
// can set several parts in one tick without them overwriting each other) and
// copies it into ONE query param, with history.replace, shortly after it
// changes. Back returns to that same history entry, so the list restores it.
// A value equal to the default leaves no param, so a clean /m/sales stays clean.
// ---------------------------------------------------------------------------
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { useLocation, useSearchParams } from "react-router-dom";

/** Encode for the URL: "" when it equals the default (the param is dropped). */
export function encodeView<T>(value: T, def: T): string {
  // Plain text (a search box) is stored as is: ?q=sofa, not ?q=%22sofa%22.
  if (typeof def === "string") return value === def ? "" : String(value);
  const s = JSON.stringify(value);
  return s === JSON.stringify(def) ? "" : s;
}

/** Decode from the URL; anything missing, broken or of the wrong shape falls back to the default. */
export function decodeView<T>(raw: string | null, def: T): T {
  if (!raw) return def;
  if (typeof def === "string") return raw as T;
  try {
    const v: unknown = JSON.parse(raw);
    if (def !== null && typeof def === "object" && !Array.isArray(def)) {
      return v && typeof v === "object" && !Array.isArray(v) ? ({ ...def, ...(v as object) } as T) : def;
    }
    return typeof v === typeof def ? (v as T) : def;
  } catch {
    return def;
  }
}

export function useUrlViewState<T>(param: string, def: T, delayMs = 250): [T, Dispatch<SetStateAction<T>>] {
  const [searchParams, setSearchParams] = useSearchParams();
  // The page this screen was drawn for. The address bar can already show the next one.
  const page = useLocation().pathname;
  const [value, setValue] = useState<T>(() => decodeView(searchParams.get(param), def));
  const encoded = encodeView(value, def);

  useEffect(() => {
    const t = window.setTimeout(() => {
      if (window.location.pathname !== page) return; // Left already; the next page may still be loading.
      // Not setSearchParams(prev => …): its prev is the URL of an older render, which undid a tab tapped meanwhile.
      const next = new URLSearchParams(window.location.search);
      if ((next.get(param) ?? "") === encoded) return;
      if (encoded) next.set(param, encoded);
      else next.delete(param);
      setSearchParams(next, { replace: true });
    }, delayMs);
    return () => window.clearTimeout(t);
    // Not setSearchParams or page: they change with the URL, which would restart the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encoded, param, delayMs]);

  return [value, setValue];
}
