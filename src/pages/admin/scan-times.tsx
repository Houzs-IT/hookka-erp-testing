// "How long a scan takes": each step of a scan on iPhones and Android phones. Figures: lib/scan-times.ts.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCachedJson } from "@/lib/cached-fetch";
import type { ScanPhone, ScanTimes } from "@/lib/scan-times";

const malaysiaDay = (daysBack = 0): string => new Date(Date.now() + 8 * 3_600_000 - daysBack * 86_400_000).toISOString().slice(0, 10);
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function Phone({ p }: { p: ScanPhone }) {
  return (
    <section className="min-w-0 rounded-md border border-[#E2DDD8] p-3">
      <h4 className="text-sm font-semibold text-[#1F1D1B]">{p.phone === "Other" ? "Phone type not known" : p.phone}</h4>
      <p className="mb-2 text-[11px] text-[#8B8580]">
        Camera opened {p.opened} {p.opened === 1 ? "time" : "times"}
        {p.gaveUp > 0 && <span className="text-[#9A3A2D]"> · {p.gaveUp} closed without reading a code, usually after {seconds(p.gaveUpMs)}</span>}
      </p>
      <table className="w-full text-xs text-[#1F1D1B]">
        <thead>
          <tr className="text-[11px] text-[#8B8580]">
            <th className="py-1 text-left font-normal">Step</th>
            <th className="py-1 text-right font-normal">Usually</th>
            <th className="py-1 text-right font-normal">Slow ones</th>
          </tr>
        </thead>
        <tbody>
          {p.steps.map((s) => (
            <tr key={s.metric} className="border-t border-[#F5F2EE]">
              <td className="py-1.5">{s.label} <span className="text-[#8B8580]">{s.count}×</span></td>
              <td className="py-1.5 text-right font-semibold">{s.count ? seconds(s.usualMs) : "—"}</td>
              <td className="py-1.5 text-right">{s.count ? seconds(s.slowMs) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function ScanTimesCard() {
  const [day, setDay] = useState(""); // "" = today
  const { data, error, refresh } = useCachedJson<{ data: ScanTimes | null }>(`/api/admin/health/scan-times${day ? `?day=${day}` : ""}`, 60);
  const figures = data?.data;
  const today = malaysiaDay();
  const yesterday = malaysiaDay(1);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium text-[#1F1D1B]">How long a scan takes</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-md border border-[#E2DDD8] bg-white p-0.5">
              <Button size="sm" variant={!day ? "primary" : "ghost"} className="h-7 px-3 text-xs" onClick={() => setDay("")}>Today</Button>
              <Button size="sm" variant={day === yesterday ? "primary" : "ghost"} className="h-7 px-3 text-xs" onClick={() => setDay(yesterday)}>Yesterday</Button>
            </div>
            <input
              type="date"
              aria-label="Another day of scans"
              max={today}
              value={day || today}
              onChange={(e) => setDay(e.target.value === today ? "" : e.target.value)}
              className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs text-[#1F1D1B]"
            />
          </div>
        </div>
        <p className="text-[11px] text-[#8B8580]">“Usually” is the middle scan of the day; one scan in ten took longer than “Slow ones”. “Next code” includes the walk to the next piece.</p>
      </CardHeader>
      <CardContent>
        {error || figures === null ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-xs text-[#5A5550]">
            The figures could not be read just now.
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={refresh}>Try again</Button>
          </div>
        ) : !figures ? (
          <div className="space-y-2"><Skeleton height={12} /><Skeleton height={12} /><Skeleton height={12} /></div>
        ) : figures.phones.length === 0 ? (
          <p className="text-xs text-[#8B8580]">Nobody scanned with a phone on this day.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">{figures.phones.map((p) => <Phone key={p.phone} p={p} />)}</div>
        )}
        {!error && !!figures?.refused?.length && (
          <div className="mt-3 text-xs text-[#1F1D1B]">
            <h4 className="text-sm font-semibold">Complete was refused</h4>
            <ul className="mt-1 space-y-1">
              {figures.refused.map((r) => (
                <li key={r.why}>{r.why}: <span className="font-semibold">{r.times}×</span> <span className="text-[#8B8580]">on {r.cards} {r.cards === 1 ? "order" : "orders"}</span></li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
