// The maintenance line and cover. It sits beside the app, never around it, so nothing behind it is unmounted or reloaded.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useInterval } from "@/lib/scheduler";
import { noticeSeen, signedInAs, upgradeNotice } from "./notice";
import { askUpgrade, dropTesterCode, keepTesterCode, nextAskIn, pressRefused, upgradeAnswer, upgradeScreen, watchUpgrade, type UpgradeAnswer } from "./state";
import { LOGO } from "./logo";
import { cancelledOn, clockTime, minutesLeft, oneTime, plannedOn, startsAtWords, SYSTEM_NAME, WORDS } from "./words";
import "./system-upgrade.css";

const TICK_MS = 1_000;

function Tester() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  const field = useId();

  const enter = async (e: FormEvent) => {
    e.preventDefault();
    const typed = code.trim();
    if (!typed || busy) return;
    setBusy(true);
    setWrong(null);
    keepTesterCode(typed);
    const answer = await askUpgrade(true);
    if (!answer?.tester) {
      dropTesterCode();
      setWrong(answer ? WORDS.wrongCode : WORDS.noAnswer);
    }
    setBusy(false);
  };

  if (!open) return <button type="button" className="hz-upgrade-link" onClick={() => setOpen(true)}>Tester</button>;
  return (
    <form onSubmit={(e) => void enter(e)}>
      <label htmlFor={field}>Tester code</label>
      <input id={field} type="password" autoComplete="off" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
      {wrong && <p role="alert" className="hz-upgrade-wrong">{wrong}</p>}
      <button type="submit" disabled={busy}>{busy ? "Checking" : "Enter"}</button>
    </form>
  );
}

function Cover({ answer, now, host, onCover }: { answer: UpgradeAnswer | undefined; now: number; host: HTMLElement; onCover: () => void }) {
  const head = useRef<HTMLHeadingElement>(null);
  const title = useId();
  const [who] = useState(signedInAs);
  const [onPhone] = useState(() => window.innerWidth < 1024);

  useEffect(() => {
    onCover();
    const before = document.activeElement as HTMLElement | null;
    // What is behind stays as it is, out of reach of Tab and of a screen reader.
    const behind = Array.from(document.body.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el !== host && !el.inert);
    for (const el of behind) el.inert = true;
    const { overflow } = document.documentElement.style;
    document.documentElement.style.overflow = "hidden";
    head.current?.focus();
    return () => {
      for (const el of behind) el.inert = false;
      document.documentElement.style.overflow = overflow;
      before?.focus?.({ preventScroll: true });
    };
  }, [host, onCover]);

  const end = answer?.expectedEndAt ?? null;
  const serverNow = now + (answer?.clockAhead ?? 0);
  const back = end !== null && end > serverNow ? clockTime(end, serverNow) : null;
  // The day on its own line, so that the time stays large and never breaks.
  const [clock, day] = (back ?? "").split(", ").reverse();
  return (
    <div role="dialog" aria-modal="true" aria-labelledby={title} className="hz-upgrade-cover">
      <div className="hz-upgrade-name"><img src={LOGO} alt="" />{SYSTEM_NAME}</div>
      <div className="hz-upgrade-main">
        <h1 id={title} ref={head} tabIndex={-1}>{WORDS.title}</h1>
        {end !== null && (
          <div className="hz-upgrade-back">
            {back ? <><div>{WORDS.back}</div>{day && <b>{day}</b>}<strong>{clock}</strong></> : WORDS.late}
          </div>
        )}
        {answer?.note && <p className="hz-upgrade-note">{answer.note}</p>}
        <p>{WORDS.text}</p>
        {who && <p className="hz-upgrade-strong">{WORDS.typed}</p>}
        {who && pressRefused() && <p className="hz-upgrade-strong">{WORDS.refused}</p>}
        {(who === "worker" || (who && onPhone)) && <p>{WORDS.clockIn}</p>}
      </div>
      <Tester />
    </div>
  );
}

/** The phone and worker screens draw their own room for a strip at the top; every other page is moved down. */
const ownRoom = (): boolean => /^\/(worker|m)(\/|$)/.test(window.location.pathname) || document.querySelector("[data-load-frame],[data-full-page]") !== null;

/** Keeps the page clear of the line, whatever its height is at this width. */
function useRoom(line: React.RefObject<HTMLDivElement | null>): void {
  const [own, setOwn] = useState(ownRoom);
  useInterval(() => setOwn(ownRoom()), TICK_MS);
  useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    const root = document.documentElement;
    const measure = () => {
      const high = `${Math.ceil(el.getBoundingClientRect().height)}px`;
      root.style.setProperty("--upgrade-bar", high);
      if (!own) return;
      root.style.setProperty("--review-strip", `calc(${high} - env(safe-area-inset-top, 0px))`);
      root.style.setProperty("--review-cover", high);
    };
    root.setAttribute("data-upgrade-bar", own ? "own" : "page");
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    return () => {
      sizes.disconnect();
      root.removeAttribute("data-upgrade-bar");
      for (const name of ["--upgrade-bar", "--review-strip", "--review-cover"]) root.style.removeProperty(name);
    };
  }, [line, own]);
}

type Press = { label: string; go: () => void };

function Bar({ strong, more, left, press }: { strong: string; more?: string; left?: string; press?: Press }) {
  const line = useRef<HTMLDivElement>(null);
  useRoom(line);
  return (
    <div ref={line} className="hz-upgrade-bar" data-soon={left === undefined ? undefined : ""}>
      <div role="status"><strong>{strong}</strong>{more && <> <span>{more}</span></>}</div>
      {left !== undefined && <div className="hz-upgrade-left">{left}</div>}
      {press && <button type="button" onClick={press.go}>{press.label}</button>}
    </div>
  );
}

export function SystemUpgrade({ host, onCover }: { host: HTMLElement; onCover: () => void }) {
  const answer = useSyncExternalStore(watchUpgrade, upgradeAnswer);
  const [clock, setClock] = useState(0);
  const now = Math.max(clock, answer?.askedAt ?? 0);
  const screen = upgradeScreen(answer, now);
  const tick = () => setClock(Date.now());

  useInterval(() => void askUpgrade(), nextAskIn(answer), { runImmediately: true });
  // Only while something is announced, covered or just reopened is a clock needed.
  useInterval(tick, screen === "none" ? null : TICK_MS);
  useEffect(() => watchUpgrade(() => setClock(Date.now())), []);
  useEffect(() => {
    const again = () => void askUpgrade();
    window.addEventListener("focus", again);
    window.addEventListener("online", again);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("online", again);
    };
  }, []);

  if (screen === "covered") return <Cover answer={answer} now={now} host={host} onCover={onCover} />;
  if (screen === "reopened") return signedInAs() ? <Bar key="reopened" strong={WORDS.reopened} /> : null;
  if (screen === "testing") {
    return <Bar key="testing" strong={WORDS.testing} press={{ label: "Leave testing", go: () => { dropTesterCode(); void askUpgrade(true); } }} />;
  }
  const serverNow = now + (answer?.clockAhead ?? 0);
  if (screen === "soon" && answer?.startsAt) {
    return <Bar key="soon" strong={WORDS.save} more={oneTime(startsAtWords(clockTime(answer.startsAt, serverNow)))} left={minutesLeft(answer.startsAt - serverNow)} />;
  }
  const notice = upgradeNotice(answer, serverNow);
  if (!notice) return null;
  const planned = notice.kind === "planned";
  return (
    <Bar
      key={notice.key}
      strong={oneTime(planned ? plannedOn(notice.startsAt, notice.endsAt) : cancelledOn(notice.startsAt))}
      more={planned ? WORDS.prepare : WORDS.workOn}
      press={{ label: "OK", go: () => { noticeSeen(notice, serverNow); tick(); } }}
    />
  );
}
