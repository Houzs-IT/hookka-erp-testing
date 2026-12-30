// Several answers that make one figure, e.g. the production revenue of four months.
// What an earlier visit left on this device is shown at once; the server is asked
// behind it and the figure changes only when an answer did.
//
// These reads used to wait for the server at every opening although the copies were
// there: Output & Cost showed "…" for seconds each time (owner 2026-12-27: 「点进去
// 的时候还是每次都要重新算过的」).
import { useCallback, useEffect, useMemo, useState } from "react";
import { cachedFetchJsonResult, peekCache, type CachedFetchResult } from "@/lib/cached-fetch";
import { useShownAgainTick } from "@/lib/shown-again";

type Answers<T> = CachedFetchResult<T>[];

const refused = (status: number) => status === 401 || status === 403;

/** One new answer beside the one on screen. A failed read never takes good figures away; a refused one does. */
export function betterAnswer<T>(old: CachedFetchResult<T> | undefined, now: CachedFetchResult<T>): CachedFetchResult<T> {
  if (!old?.ok) return now;
  if (!now.ok) return refused(now.status) ? now : old;
  return JSON.stringify(old.data) === JSON.stringify(now.data) ? old : now;
}

/** The list on screen, itself when nothing in it changed: a chart does not move for the same figures. */
export function betterAnswers<T>(old: Answers<T> | null, now: Answers<T>): Answers<T> {
  const next = now.map((r, i) => betterAnswer(old?.[i], r));
  return old && next.length === old.length && next.every((r, i) => r === old[i]) ? old : next;
}

/** `answers` is null until every address has a copy or an answer. Pass [] to ask nothing. */
export function useKeptMany<T>(urls: readonly string[]): { answers: Answers<T> | null; refresh: () => void } {
  const key = urls.join("\n");
  const kept = useMemo<Answers<T> | null>(() => {
    const copies = key ? key.split("\n").map((url) => peekCache<T>(url)) : [];
    return copies.length > 0 && copies.every((data) => data !== null) ? copies.map((data) => ({ ok: true, data: data as T })) : null;
  }, [key]);
  const [got, setGot] = useState<{ key: string; answers: Answers<T> } | null>(null);
  const [tick, setTick] = useState(0);
  const shownAgain = useShownAgainTick(key);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void Promise.all(key.split("\n").map((url) => cachedFetchJsonResult<T>(url))).then((now) => {
      if (live) setGot((prev) => ({ key, answers: betterAnswers(prev?.key === key ? prev.answers : kept, now) }));
    });
    return () => { live = false; };
  }, [key, kept, tick, shownAgain]);
  const refresh = useCallback(() => {
    // "Try again" after a failure shows that it is loading.
    setGot((prev) => (prev?.answers.some((r) => !r.ok) ? null : prev));
    setTick((t) => t + 1);
  }, []);
  return { answers: got?.key === key ? got.answers : kept, refresh };
}

/** Loading, refused, failed or ready, for a card that says which. */
export function statusOfAnswers(answers: Answers<unknown> | null): "loading" | "denied" | "error" | "ready" {
  if (!answers) return "loading";
  const bad = answers.find((r) => !r.ok);
  return !bad || bad.ok ? "ready" : refused(bad.status) ? "denied" : "error";
}
