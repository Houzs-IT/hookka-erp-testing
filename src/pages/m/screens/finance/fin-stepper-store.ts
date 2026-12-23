// The Home Finance view's period stepper lives in Home's view bar (beside the Finance pill, as the prototype draws it),
// while its state belongs to the Finance tabs below. This tiny store carries the stepper from one to the other.
import { useSyncExternalStore } from "react";

export type FinStepper = { label: string; onPrev?: () => void; onNext?: () => void };
let cur: FinStepper | null = null;
const subs = new Set<() => void>();

export function setFinStepper(s: FinStepper | null) {
  cur = s;
  subs.forEach((f) => f());
}
export function useFinStepper(): FinStepper | null {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => cur, () => null);
}
