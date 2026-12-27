// AI permissions, one level for one or several modules (owner 27 Dec 2026): what is sent, and what the
// question before it says. The server checks the list again and saves all of it or nothing (lib/mcp-switch-plan.ts).

export type Level = "off" | "normal" | "high";
export type SwitchSet = { module: string; normal: boolean; high: boolean };
type Row = { module: string; label: string; hasHigh: boolean; level: Level };

export const LEVEL_WORDS: Record<Level, string> = { off: "Off", normal: "Normal", high: "+ High-risk" };

/** A module without high-risk changes gets Normal when + High-risk is asked for. */
const levelFor = (level: Level, hasHigh: boolean): Level => (level === "high" && !hasHigh ? "normal" : level);

export function toSet(module: string, level: Level, hasHigh: boolean): SwitchSet {
  const lv = levelFor(level, hasHigh);
  return { module, normal: lv !== "off", high: lv === "high" };
}

export type ManyPlan = { list: SwitchSet[]; title: string; lines: string[]; notes: string[] };

/** The ticked modules at one level: only those that change are sent, and each is named with before and after. */
export function planMany(rows: readonly Row[], level: Level): ManyPlan {
  const change = rows.filter((r) => r.level !== levelFor(level, r.hasHigh));
  const n = change.length;
  const same = rows.length - n;
  const noHigh = level === "high" ? change.filter((r) => !r.hasHigh).length : 0;
  return {
    list: change.map((r) => toSet(r.module, level, r.hasHigh)),
    title: `Set ${n} module${n === 1 ? "" : "s"} to ${LEVEL_WORDS[level]}?`,
    lines: change.map((r) => `${r.label}: ${LEVEL_WORDS[r.level]} → ${LEVEL_WORDS[levelFor(level, r.hasHigh)]}`),
    notes: [
      noHigh ? `${noHigh} of them ${noHigh === 1 ? "has" : "have"} no high-risk changes and ${noHigh === 1 ? "gets" : "get"} Normal.` : "",
      same ? `${same} ticked ${same === 1 ? "module already has" : "modules already have"} this and ${same === 1 ? "stays" : "stay"} as ${same === 1 ? "it is" : "they are"}.` : "",
      level === "high" ? "Each high-risk change still needs the person's own Approve." : "",
    ].filter(Boolean),
  };
}
