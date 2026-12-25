// ---------------------------------------------------------------------------
// mcp-propose-checks.ts — the checks every change proposal passes before it is
// stored (review 2026-12-17: shared by propose_change / propose_bulk_change and
// the in-app "propose the remaining rows again" of an interrupted bulk, so
// neither can skip one): the main switch, each call's route (never → refused),
// the fence, the company-account check (#1781), the call's own tier, the
// person's permission for the route, each module switch for its tier, and the
// before-read as the person.
// ---------------------------------------------------------------------------
import { permissionWords } from "./mcp-words";
import { kindAllowed } from "./mcp-actions";
import { callTier, changeRequestAllowed, companyAccountError, matchRoute, missingRoutePermission, moduleAllowed, readBefore, type ChangeDeps, type ChangePayload, type Tier } from "./mcp-change";

/**
 * The module switches a payload needs: one per module + tier. A bulk change:
 * each row's own (its tier taken again from the route and body, never lower
 * than stored).
 */
export function bulkGateRows(p: ChangePayload): { module: string; tier: Tier }[] {
  if (!p.bulkRows) return [{ module: p.module, tier: p.tier }];
  const out = new Map<string, { module: string; tier: Tier }>();
  p.bulkRows.forEach((r, i) => {
    const hit = matchRoute(p.requests[i].method, p.requests[i].path);
    const tier: Tier = r.tier === "high" || (hit && callTier(hit.route, p.requests[i].body).tier === "high") ? "high" : "normal";
    const k = `${r.module}|${tier}`;
    if (!out.has(k)) out.set(k, { module: r.module, tier });
  });
  return [...out.values()];
}

/** Every pre-check of a proposal. Raises p.tier to high where a call is high. */
export async function checkProposal(cd: ChangeDeps, p: ChangePayload, tool: string): Promise<{ ok: true } | { ok: false; status: number; text: string }> {
  const fail = (text: string, status: number) => ({ ok: false as const, text, status });
  const main = await kindAllowed(cd.db, "change");
  if (main) return fail(main, 403);
  for (const r of p.requests) {
    // An attachment (propose_attachment only): its own fence and route; always high.
    if (r.upload && tool !== "propose_attachment") return fail("Only propose_attachment attaches files.", 403);
    if (r.upload) {
      const fence = changeRequestAllowed(r);
      if (!fence.ok) return fail(fence.error, 400);
      p.tier = "high";
      const lacks = await missingRoutePermission(cd, fence.route);
      if (lacks) return fail(`Not available to your role — your account does not have permission to ${permissionWords(lacks)}. Ask a Super Admin for access.`, 403);
      continue;
    }
    const hit = matchRoute(r.method, r.path);
    if (!hit || hit.route.tier === "never") return fail("The AI connector is not allowed to make this change. Do it in Hookka yourself.", 403);
    const fence = changeRequestAllowed(r);
    if (!fence.ok) return fail(fence.error, 400);
    const acct = await companyAccountError(cd.read, r);
    if (acct) return fail(acct, 400);
    // The call's own tier: money, a cancel / void / reverse, a list of lines → high.
    if (callTier(hit.route, r.body).tier === "high") p.tier = "high";
    const lacks = await missingRoutePermission(cd, hit.route);
    if (lacks) return fail(`Not available to your role — your account does not have permission to ${permissionWords(lacks)}. Ask a Super Admin for access.`, 403);
  }
  for (const g of bulkGateRows(p)) {
    const off = await moduleAllowed(cd.db, g.module, g.tier);
    if (off) return fail(off, 403);
  }
  const unreadable = await readBefore(cd, p);
  if (unreadable) return fail(`Cannot propose this — ${unreadable} A record you cannot read cannot be changed through the AI.`, 403);
  return { ok: true };
}
