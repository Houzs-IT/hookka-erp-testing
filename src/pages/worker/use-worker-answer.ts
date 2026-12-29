import { useCallback, useEffect, useState } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { dropWorkerCopy, saveWorkerCopy, signedInWorker, workerCopy } from "@/lib/worker-copies";
import { LostAnswer, whyLost } from "./lost";
import type { Lost } from "./scan-types";

/** `gone`: this worker may not see it, or it is not there. */
type Why = { gone?: boolean; refused?: string; lost?: Lost };
type State<T> = Why & { path: string; data: T | null; failed: boolean };
type Got<T> = Why & { data: T | null; answer?: unknown };

export const TRY_AGAIN_MS = 3_000;
/** The server's own stored figures were past their age: it is making new ones, so they are worth asking for. */
export const isRenewing = (answer: unknown): boolean => (answer as { renewing?: unknown } | null)?.renewing === true;

async function ask<T>(path: string, read: (answer: unknown) => T | null): Promise<Got<T>> {
  try {
    const res = await workerFetch(path);
    if (res.status >= 500) throw new LostAnswer(res.status);
    const answer: unknown = await res.json();
    return {
      data: res.ok ? read(answer) : null,
      answer,
      gone: res.status === 403 || res.status === 404,
      refused: (answer as { error?: unknown } | null)?.error?.toString(),
    };
  } catch (e) {
    return { data: null, lost: whyLost(e) };
  }
}

/**
 * The figures of a worker page: what this phone showed last time at once, then the server's answer.
 * `read` returns null for an answer the page cannot draw; the copy goes through the same check, since an older
 * release may have saved it. Define `read` outside the component. A read that got no answer is tried once more
 * by itself, and again when the internet is back. An answer the server is just making again is asked for once more. Until then the copy stays on the screen and the frame says
 * that something could not be loaded; with no copy the page shows `lost` (WorkerNotLoaded).
 * `url`: what to ask instead of `path`, worked out at each ask; the copy stays under `path`. Outside the component too.
 */
export function useWorkerAnswer<T>(path: string, read: (answer: unknown) => T | null, url?: () => string) {
  const opened = (): State<T> => ({ path, data: read(workerCopy(path)), failed: false });
  const [state, setState] = useState(opened);
  const [turn, setTurn] = useState(0);
  // Another month or another range.
  if (state.path !== path) setState(opened());

  useEffect(() => {
    let left = false;
    const worker = signedInWorker();
    // eslint-disable-next-line no-restricted-syntax -- one wait inside an async read; a page that was left stops after it
    const wait = () => new Promise((r) => setTimeout(r, TRY_AGAIN_MS));
    const show = ({ data, gone, refused, lost, answer }: Got<T>) => {
      if (data !== null) saveWorkerCopy(worker, path, answer);
      else if (gone) dropWorkerCopy(path);
      if (left) return;
      setState((s) => ({ path, data: data ?? (gone ? null : s.data), failed: data === null, gone, refused, lost }));
    };
    void (async () => {
      const once = () => ask(url?.() ?? path, read);
      let got = await once();
      if (got.lost && !left) {
        await wait();
        if (!left) got = await once();
      }
      show(got);
      if (left || got.data === null || !isRenewing(got.answer)) return;
      await wait();
      if (!left) show(await once());
    })();
    return () => {
      left = true;
    };
  }, [path, turn, read, url]);

  const again = useCallback(() => {
    setState((s) => ({ ...s, failed: false }));
    setTurn((n) => n + 1);
  }, []);
  const { data, failed, gone, refused, lost } = state;
  useEffect(() => {
    if (!failed) return;
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [failed, again]);
  return { data, loading: data === null && !failed, failed, gone, refused, lost, again };
}
