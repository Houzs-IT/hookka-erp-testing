// "When is it slow": the working day in five parts, each with the pages people waited on. Figures: lib/slow-times.ts.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCachedJson } from "@/lib/cached-fetch";
import { hoursOf, partsOfDay, type SlowPage, type SlowPart, type SlowTimes } from "@/lib/slow-times";

const TOP = 5;

/** "2026-12-27T08:30…" in Malaysia. */
const malaysiaTime = (daysBack = 0): string => new Date(Date.now() + 8 * 3_600_000 - daysBack * 86_400_000).toISOString();
const dayWords = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
const times = (n: number): string => (n === 1 ? "once" : `${n} times`);

function PageRow({ page }: { page: SlowPage }) {
  return (
    <li className="border-t border-[#F5F2EE] py-1.5" title={page.requests.length ? `Slow requests: ${page.requests.map((r) => `${r.path} ${r.n}x`).join(", ")}` : undefined}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 text-xs text-[#1F1D1B]">{page.name}</span>
        <span className="shrink-0 text-xs font-semibold text-[#1F1D1B]">{page.waits}×</span>
      </div>
      <p className="text-[11px] text-[#8B8580]">
        longest {(page.worstMs / 1000).toFixed(1)} s{page.people > 1 ? ` · ${page.people} people` : ""}
        {page.lost > 0 && <span> · {times(page.lost)} no answer came{page.broken > 0 ? ` (internet broke off ${times(page.broken)})` : ""}</span>}
        {page.blank > 0 && <span className="text-[#9A3A2D]"> · {times(page.blank)} empty for 15 s</span>}
      </p>
    </li>
  );
}

function PartBox({ part, notYet, all }: { part: SlowPart; notYet: boolean; all: boolean }) {
  const pages = all ? part.pages : part.pages.slice(0, TOP);
  return (
    <section className="rounded-md border border-[#E2DDD8] p-3">
      <h4 className="text-sm font-semibold text-[#1F1D1B]">{part.label}</h4>
      <p className="text-[11px] text-[#8B8580]">{part.hours}</p>
      {notYet ? (
        <p className="mt-2 text-xs text-[#8B8580]">Not yet.</p>
      ) : (
        <>
          <p className="mb-2 mt-2 text-xs text-[#5A5550]">
            {part.waits === 0 ? "Nobody waited" : <><strong className="text-[#1F1D1B]">{part.waits}</strong> {part.waits === 1 ? "wait" : "waits"}</>} · {part.opens.toLocaleString()} pages opened
            {part.lost > 0 && <span className="block text-[11px] text-[#8B8580]">In {part.lost} of them no answer came{part.broken > 0 ? `; in ${part.broken} the internet there broke off` : ": weak internet there, or the system took too long"}.</span>}
          </p>
          <ul>{pages.map((p) => <PageRow key={p.name} page={p} />)}</ul>
        </>
      )}
    </section>
  );
}

export function SlowTimesCard() {
  const [day, setDay] = useState(""); // "" = today
  const [all, setAll] = useState(false);
  const { data, error, refresh } = useCachedJson<{ data: SlowTimes | null }>(`/api/admin/health/slow-times${day ? `?day=${day}` : ""}`, 60);
  const figures = data?.data;
  const now = malaysiaTime();
  const today = now.slice(0, 10);
  const yesterday = malaysiaTime(1).slice(0, 10);
  const minuteNow = Number(now.slice(11, 13)) * 60 + Number(now.slice(14, 16));
  const more = figures?.parts.some((p) => p.pages.length > TOP);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium text-[#1F1D1B]">When is it slow{figures ? ` — ${dayWords(figures.day)}` : ""}</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-md border border-[#E2DDD8] bg-white p-0.5">
              <Button size="sm" variant={!day || day === today ? "primary" : "ghost"} className="h-7 px-3 text-xs" onClick={() => setDay("")}>Today</Button>
              <Button size="sm" variant={day === yesterday ? "primary" : "ghost"} className="h-7 px-3 text-xs" onClick={() => setDay(yesterday)}>Yesterday</Button>
            </div>
            <input
              type="date"
              aria-label="Another day"
              max={today}
              value={day || today}
              onChange={(e) => setDay(e.target.value === today ? "" : e.target.value)}
              className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs text-[#1F1D1B]"
            />
          </div>
        </div>
        <p className="text-[11px] text-[#8B8580]">How often somebody waited longer than 3 seconds for a page, and which page it was. Office and workers’ phones, Malaysia time.</p>
      </CardHeader>
      <CardContent>
        {error || figures === null ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-xs text-[#5A5550]">
            The figures could not be read just now.
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={refresh}>Try again</Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
            {figures
              ? figures.parts.map((p) => <PartBox key={p.key} part={p} all={all} notYet={figures.day === today && p.key !== "night" && p.fromMin > minuteNow} />)
              : partsOfDay(480, 1080).map((p) => (
                  <section key={p.key} className="rounded-md border border-[#E2DDD8] p-3">
                    <h4 className="text-sm font-semibold text-[#1F1D1B]">{p.label}</h4>
                    <p className="text-[11px] text-[#8B8580]">{hoursOf(p)}</p>
                    <div className="mt-3 space-y-2"><Skeleton height={12} /><Skeleton height={12} /><Skeleton height={12} /></div>
                  </section>
                ))}
          </div>
        )}
        {more && !error && (
          <button type="button" onClick={() => setAll(!all)} className="mt-3 text-xs text-[#6B5C32] underline">
            {all ? `Only the ${TOP} slowest pages` : "Show every page"}
          </button>
        )}
      </CardContent>
    </Card>
  );
}
