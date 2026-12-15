# RBAC Remediation — current state and the way through

> **Last verified: 2026-12-15** (branch `fix/security-hk-02-08`, to `main`): HK-04 / HK-05 of the 2026-12-15 security audit — the finance / purchasing / HR read gates and the `files.ts` deny-by-default listed under "Done 2026-12-15" below; re-ran `node audit-rbac.mjs` (115 ungated reads, was 134). Nothing else re-checked.
> **Last verified: 2026-11-10** (branch `feat/flow-attachments`, to `main`): finding 1 — `files.ts` now maps the FLOW document types to their resource (`src/lib/flow-files.ts` `flowFileResource`, review C1-5); re-read `src/api/routes/files.ts`. Nothing else re-checked.
> **Last verified: 2026-11-09** (branch `fix/security-batch`, to `main`): re-read `src/api/lib/rbac.ts` — every unresolved path still denies; added `tests/rbac-default-deny.test.mjs` (see the line under "Two fail-open paths"). Nothing else re-checked.
> **Last verified: 2026-10-13** (branch `feat/it-support-to-main`, staging to `main`): finding 2b below (`it-support.ts` is self-scoped, not a hole). Nothing else re-checked.
> **Last verified: 2026-10-05** (branch `feat/permissions-tab-main`, ported from staging): added the per-account layer above the role lookup ("Where a role's permissions actually come from"). Nothing else re-checked.
>
> **Last verified: 2026-09-29** — project refs replaced by their `.env` names (`SUPABASE_*_REF`); the old Tokyo staging project is retired. Nothing else re-checked.
>
> **Last verified: 2026-09-24** — rebased onto `main` (215 commits of drift, cherry-picked clean) and
> re-measured: scanner against this branch, plus the PRODUCTION grant counts quoted below. Previously against `src/api/lib/rbac.ts` (fail-opens closed) and `src/api/routes/{attendance,leaves,files,working-hour-entries,cash-flow,stock-value,forecasts,sessions}.ts`,
> `src/api/lib/{rbac,nav-permissions}.ts`, `src/dashboard-routes.tsx`. Every claim below was
> read out of the source on that date, not inferred from a plan or a migration.

## The problem in one paragraph

Being logged in is currently enough to read most of the ERP. Role only decides what appears
in the sidebar; it does not decide what the API answers. Type the address and the page loads
and the data arrives. Two calls look almost identical in a diff and do different jobs —
`getOrgId(c)` answers *which company's data*, `requirePermission(c, …)` answers *is this
person allowed*. Handlers that mutate got the second one. Handlers that only read usually
did not.

Audit of 2026-09-11 (`audit-rbac.mjs`, repo root): **1,012 handlers — 817 gated, 60
deliberately public, 135 with no gate (9 write, 126 read).**

## Two fail-open paths — CLOSED 2026-09-15 (commit 138b636d)

`src/api/lib/rbac.ts`. Both defaults used to be `["*:read"]`, which made any unrecognised
role text — and any transient failure of the permission lookup — a read-the-whole-ERP
account, and let every gate elsewhere be walked around. Verified closed by reading the file:

| Site | Now |
|---|---|
| L133 | No rows and no legacy default → warns and returns an **empty** set. Denies everything. |
| L240 | `set = new Set(LEGACY_ROLE_DEFAULTS[role] ?? [])` in the `catch`. Denies everything. |

`/me/permissions` returns `[]` for this case too, so the menu and the gate now agree. The fix
for a role that holds nothing is to seed its grants — never to widen these two lines again.

**Default-deny regression test (2026-11-08 hardening batch).** `tests/rbac-default-deny.test.mjs` pins the
plain "nothing configured" cases: an unknown resource (DB-backed role with other grants, and every
code-defined role), a role with no grant / no grants at all / the legacy `USER` role, and a request with no
role or an empty role (401 from the gate, `false` from `hasPermission`, no dashboard-tab escape).

**One thing this changes that the tests cannot see.** In the sandbox no account rides the old
fallback, so the suite passes either way. On staging or production an account on an
unrecognised role text was silently getting read-everything and now gets nothing. Before this
reaches real users, run against staging:

```sql
select u.role, count(*) as accounts
from users u
where u.role not in (select name from roles)
group by u.role;
```

Any row returned is an account that will lose access the moment this deploys. That is the
correct outcome, but it should be a decision, not a surprise.

## Production blast radius — MEASURED 2026-09-24, before deploying the gates

Closing the fail-opens means a role with **zero** rows in `role_permissions` is refused everything
instead of silently reading everything. Measured on prod before merging, not assumed:

| Role | Users | Grants | After deploy |
|---|---|---|---|
| SUPER_ADMIN | 8 | 284 | unchanged (wildcard short-circuit) |
| SALES | 3 | 65 | unchanged (code policy) |
| OFFICE | 2 | 59 | unchanged (code policy, `allExcept`) |
| QA | 2 | 31 | **loses attendance + leaves** — the intent |
| R_AND_D | 2 | 49 | **loses attendance + leaves** |
| FINANCE | 1 | 53 | **loses attendance + leaves** |
| HR | 1 | 31 | unchanged — holds attendance / leaves / workers read |
| PRODUCTION | 1 | 46 | **loses attendance + leaves** |
| READ_ONLY | 1 | 8 | **loses them** — 8 explicit grants, so the legacy `*:read` never applies |
| PROCUREMENT / WAREHOUSE / WORKER | 0 / 0 / — | 53 / 44 / 12 | WORKER keeps `attendance:read` |

**No role with users has 0 grants**, so the fail-open closure locks nobody out of their own module.
What changes is cross-module reading of staff personal data — clock-in times, punch selfies, sick
leave — which every logged-in account could read by typing the URL until now.

`attendance:read` / `leaves:read` in `role_permissions` today: **HR, SUPER_ADMIN**, and WORKER
(attendance only). FINANCE holds **no** `payroll` / `payslips` / `workers` grant at all, so payroll is
not run from that role and losing attendance is not a functional regression for it.

If a role does need it back, it is one row, and the 403 body names the exact missing permission:

```sql
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE upper(r.name) = 'FINANCE' AND p.resource = 'attendance' AND p.action = 'read';
```


## What is already done (cherry-picked onto `main` as `fix/rbac-read-gates`, 2026-09-24)

| File | State |
|---|---|
| `src/api/routes/attendance.ts` | All 4 handlers gated. `GET /` and `GET /:id/photo` → `attendance:read`. |
| `src/api/routes/leaves.ts` | All 6 handlers gated. `GET /` and `GET /balances` → `leaves:read`. |
| `src/dashboard-routes.tsx` | Central guard at L566 — `DASHBOARD_ROUTE_ELEMENTS` wraps every route whose path resolves through `resourceForNav`. |
| `tests/attendance-list-no-photo-blobs.test.mjs` | `c.set('userRole', 'HR')` added to the `call()` helper so the existing test still reaches the handler. |

Verified live in a local session: QA receives 403 with
`{ missingPermission: 'attendance:read', role: 'QA' }`.

## Done 2026-12-15 (security audit HK-04 / HK-05)

`requireAnyRead(c, LIST)` (`src/api/lib/rbac.ts`) with the lists in `src/api/lib/read-gates.ts`:
allowed when the caller reads ANY module whose screens fetch the endpoint, else 403 naming the
endpoint's own resource. Gated: `cash-flow` `GET /`; `stock-value` `GET /`, `/:id`; `forecasts`
`GET /`; `purchase-invoices` `GET /`, `/:id`; `suppliers` `GET /`, `/:id` (bank account blanked
unless `suppliers` / `accounting` / `payments`); `supplier-materials` `GET /`, `/:id`;
`price-history` `GET /`; `goods-in-transit` `GET /`, `/:id`; `customers` `GET /`, `/:id`;
`working-hour-entries` `GET /`, `/summary`, `/dept-category-summary`, `/daily-breakdown`.
Test: `tests/security-hk04-read-gates.test.mjs`. `files.ts`: see finding 1 below.

## Still open — read out of the source, not assumed

**Nav map gaps** — `src/api/lib/nav-permissions.ts` holds `/settings/organisations` and
`/settings`. It has **no `/settings/users`** (so user management inherits the `settings`
permission) and **no `/admin/health`** (which needs a SUPER_ADMIN-only resource, and that
resource must then be added to OFFICE's `allExcept` exclusion list or OFFICE gets it free).

**The route guard only covers what the nav map names.** `DASHBOARD_ROUTE_ELEMENTS` wraps a
route only when `resourceForNav(path)` resolves, and that function walks `NAV_RESOURCE` — 48
prefixes. Measured 2026-09-15: of **118 dashboard routes, 103 are guarded and 15 are not**,
because no prefix matches them:

```
/admin/health          /analytics/forecast    /dashboard-b
/delivery-test         /delivery-test/:id     /production-test
/production-test/:id   /production-test/department/:code
/production-test/fg-scan  /production-test/scan
/reports               /service-orders        /service-orders/:id
/setup-2fa             /suppliers/:id
```

`/reports` and `/service-orders` are real pages with real data. The `*-test` routes and
`/dashboard-b` look like leftovers and may simply want deleting — check before mapping them.
`/setup-2fa` is correctly unguarded: a user must reach it before holding anything.

Note also there is **no `/attendance` route** — the attendance data is fetched by the
`/employees` page, which maps to `workers`. Testing `/attendance` in the address bar renders
the app shell for a path that does not exist and proves nothing; use `/employees`.

**Ungated handlers, by file**

| File | Open |
|---|---|
| `files.ts` | `GET /`, `GET /:id`, `GET /:id/download`, `GET /:id/stream`, `PATCH /:id/cover` |
| `working-hour-entries.ts` | `GET /summary`, `GET /dept-category-summary`, `GET /daily-breakdown`, `GET /` |
| `cash-flow.ts` | `GET /` |
| `stock-value.ts` | `GET /`, `GET /:id` |
| `forecasts.ts` | `GET /` |
| ~110 others | see `audit-rbac.mjs` output |

## Three findings that change the obvious plan

**1. `files.ts` is not a one-line fix.** Upload is gated on `files:create`, delete on
`files:delete`, and reads are open. Adding `requirePermission(c, "files", "read")` would
change nothing, because every code-defined role already holds `files: create+read` from the
`EVERYONE` base in `role-policy.ts`. A file has to inherit the gate of the thing it is
attached to — a customer PO checks `customers:read`, a QC photo checks `qc:read` — which
means mapping `resourceType` to a resource and choosing a default for anything unmapped.
Recommend deny. Note also that `GET /:id/download` issues a **presigned Supabase URL valid
for 300 seconds**, so once the link exists the object is outside the permission system
entirely.

**Partly done (2026-11-10, review C1-5).** The flow-document types now inherit their
document's gate: `PO`/`PO_LINE`, `GRN`/`grn`/`GRN_LINE`, `PI`/`PI_LINE`, `DO`/`DO_LINE`,
`INVOICE`/`INVOICE_LINE`, `DR`/`DR_LINE` → `purchase-orders` / `grn` / `purchase-invoices` /
`delivery-orders` / `invoices` / `delivery-returns`. List-by-type, metadata, download and
stream need `read`; upload needs `update`; delete needs `files:delete` and `update`; the
unfiltered list drops rows the reader may not read. Every OTHER type is unchanged (open read,
`files:create` / `files:delete`) — the deny-by-default for unmapped types is still open, and
the 300-second presigned URL still escapes the gate once issued.

**Deny-by-default done (2026-12-15, HK-05).** An attachment type with no mapped resource now
needs `files:read` AND read on a resource named in `src/lib/flow-files.ts`'s second map
(payment vouchers / journals / bills → `accounting`, worker penalty evidence →
`worker-penalties`, …); a type in neither map is refused (Super Admin / Admin excepted). The
unfiltered list drops what the reader may not open. Test: `tests/security-hk05-files-gate.test.mjs`.

**2. `sessions.ts` is not a hole — do not "fix" it.** `audit-rbac.mjs` flags `GET /` and
`DELETE /:id` as ungated. Reading them: both bind every query to `ctxUserId(c)`
(`WHERE id = ? AND userId = ?`) and the delete emits an audit row with `scope: "self"`.
Self-scoped is the correct model for session management; a permission gate would be wrong
here. Scanner limitation, confirmed by hand.

**2b. `it-support.ts` is the same case — do not "fix" it either.** `audit-rbac.mjs` lists all 7
`/api/it-support` handlers as ungated. Each one starts with `hubFor(c)`, which refuses a request
with no session user (401) and sends that user's id to the IT Hub as `X-Reporter-Id`; the hub
returns only that reporter's tickets. There is no cross-user read to gate and no id taken from
the request (`tests/it-support.test.mjs` asserts both). Every login may report an issue, so a
grantable resource here would only be a way to lock someone out of asking for help.

**3. `working-hour-entries.ts` has already chosen its resource.** Every write in that file
gates on `attendance:create` / `update` / `delete`, and `GET /nonprod-requests` on
`attendance:read`. The four open GETs are an omission, not an undecided design.
`GET /production-revenue` is the one exception and uses `revenue-figures:read`.

**4. A tenth ungated write, missing from the 09-11 audit.** `PATCH /api/files/:id/cover`
has no permission check and runs `ALTER TABLE file_assets ADD COLUMN IF NOT EXISTS
sort_order INTEGER` **on every request** — any logged-in account of any role can trigger
DDL on a request path. Gate it with the rest of `files.ts` and move the ALTER into a
migration.

## Where a role's permissions actually come from — check this before editing any grant

**First, per account (2026-09-30, branch `feat/account-permissions-tab`).** Before any of the
role logic below, the gate (`rbac.ts` `getEffectivePermissions`) and the menu
(`/me/permissions`) both ask `lib/user-permissions.ts` whether *this account* has its own list
in `user_permissions`. If it does, that list is the whole answer and the role is not consulted.
The list is written only by a Super Admin from Settings → User Management → **Permissions**
(`/api/user-permissions`). An account never edited has no row and falls through to the role
exactly as described below. SUPER_ADMIN / ADMIN short-circuit before either and cannot be edited.
So "what can this person do" = their row if one exists, otherwise their role — check the row
first (`SELECT permissions FROM user_permissions WHERE user_id = ?`).

`rbac.ts:86` short-circuits **before** the `role_permissions` query:

```ts
const coded = permissionsForRole(role);
if (coded) return coded;
```

So there are two populations, and they behave differently:

| | Roles | Source of truth |
|---|---|---|
| Code-defined | `SALES`, `OFFICE`, `QA`, `R_AND_D`, `HR` | `role-policy.ts` — `CODE_ROLE_POLICIES` |
| Table-defined | `SUPER_ADMIN`, `ADMIN`, `FINANCE`, `PROCUREMENT`, `PRODUCTION`, `WAREHOUSE`, `WORKER`, `READ_ONLY` | `role_permissions` |

**Rows in `role_permissions` for a code-defined role are dead data — never read.** Measured in
the sandbox 2026-09-15: HR, QA, OFFICE and R_AND_D each carry 8 rows there (`mail-center` ×4,
`settings` ×4) and not one of them affects a request. Granting HR something by inserting a row
will appear to work and will do nothing. Edit `role-policy.ts` instead.

This was checked because HR's table rows contain **no** `attendance:read` and **no**
`leaves:read`, which would have meant yesterday's gates locked HR out of the two screens HR
exists to use. They do not: `role-policy.ts:359-370` gives HR `attendance: OPEN` and
`leaves: OPEN`, and the code path wins. QA has neither, which is why QA correctly receives the
403. The fix is safe. Confirm it against the seeded data rather than taking this paragraph's
word for it.

## Sandbox seed — done 2026-09-15

`scripts/seed-sandbox-rbac.sql`, applied to hookka-sandbox (`SUPABASE_SANDBOX_REF`):

| Table | Rows |
|---|---|
| `workers` | 8 (7 active, 1 resigned) |
| `attendance_records` | 350 over 2026-07-07 → 2026-09-14 — 302 PRESENT, 33 LATE, 15 ABSENT, 88 carrying a `clockinphoto` path |
| `working_hour_entries` | 240 |
| `leaves` | 12 across ANNUAL / MEDICAL / UNPAID / EMERGENCY and all three statuses |

Every row's id is prefixed `seed-`; the script deletes its own rows before re-inserting, and
refuses to run against a database holding more than 100 attendance rows or 50 users. All
names, IC numbers, phone numbers and coordinates are invented. `clockinphoto` holds a path
only — there is no object behind it, which is enough to exercise the `GET /:id/photo` gate.

Logins were **not** seeded; password hashes belong to the app. The sandbox has SUPER_ADMIN,
FINANCE, SALES, HR and QA accounts, which covers the gates being built. Add OFFICE and
R_AND_D through the app if needed.

## The loop — run once per batch, never skip step 3 or 6

1. Pick a batch — one resource group, not one endpoint.
2. Add `requirePermission(c, resource, "read")` as the handler's **first** line, above `getOrgId`.
3. Write the denial test — a role without the grant gets **403** and a `missingPermission`
   body. **Asserting "no rows came back" is not a test.** This system has four separate
   confirmed cases of a failure reporting success, the most recent being `/api/attendance`
   answering `{success: true, data: [], total: 0}` with the database unreachable. An
   emptiness assertion passes against a working gate, a broken gate and a dead connection
   alike.
4. `npm test` locally, against the seeded sandbox.
5. `node audit-rbac.mjs` — the ungated count must drop by exactly the number gated.
6. Log in as each affected role and type the URL directly. Confirm the refusal in the
   browser, not only in test output.
7. Commit — one commit per batch, resource named in the message.
8. Optional staging check (real data, read-only, confirmation only), then push to
   `zaim-dev-branch`.

## Order of work

0. ~~Commit the verified fix~~ done · ~~`.dev.vars` to the sandbox~~ done ·
   ~~seed the sandbox~~ done · ~~close the two fail-opens in `rbac.ts`~~ done (138b636d) ·
   **remaining: the nav-map gaps — `/settings/users`, `/admin/health`, and the 15 dashboard
   routes with no mapping at all (see below).**
1. `files.ts` — needs the `resourceType` design first.
2. `working-hour-entries.ts` ×4, `rd-projects/:id/labour-hours`.
3. `cash-flow`, `stock-value` ×2, `forecasts`, `purchase-invoices` ×2.
4. Pricing, `customers`, `suppliers`, `supplier-materials`.
5. `dashboard-overview`, `organisations`, `departments`, `kv-config/:key`.
6. Operational bulk (BOM, production orders, QC, scheduling, warehouse, 3PL) + the
   remaining ungated writes.
7. Wire `audit-rbac.mjs` into CI the way `.github/workflows/secret-hygiene.yml` is wired,
   so a new ungated read endpoint surfaces the day it lands.

## Structural problems that survive every gate above

- **OFFICE is defined by exclusion.** `allExcept([...])` in `role-policy.ts` grants
  everything not on a list, so every resource added to the system from now on is granted to
  OFFICE by default on the day it is created. An allow-list inverts that. Needs sign-off —
  flipping it will refuse things OFFICE staff can do today.
- **Three places define permissions.** Five roles in `role-policy.ts`, six in the
  `role_permissions` table, and `SUPER_ADMIN` / `ADMIN` short-circuit to `*:*` at
  `rbac.ts:210` before either runs.

## Unaudited, and the largest unknown in the system

`POST /api/assistant/chat` has no entry gate. It is role-aware — it reads `userRole` and
computes `isSuperAdminRole` — but whether its tools enforce per-resource permissions is
unknown. With tool access plus a mail-inbound worker reading real customer email, it is a
prompt-injection surface as well as an RBAC one. It needs its own audit; it is not a row in
the queue above. Also unread: session and token handling, `public-do-qr.ts`, and the
`assistant-history` write paths.

## Environment rules — these are not negotiable

- **Sandbox for development.** Supabase `SUPABASE_SANDBOX_REF`. Staging
  (`SUPABASE_STAGING_REF`; the old Tokyo project is retired — see CLAUDE.md) is a
  production clone and is for read-only confirmation only,
  never the surface a fix is developed against. Production (`SUPABASE_PROJECT_REF`) is never
  written to from this work.
- **Say which environment** any command or query touches, every time, before running it.
- **Fixes are finished and verified locally first.** Pushing is never a way to get something
  testable.
- **Never print a credential** — not into the terminal, not into a commit, not into a chat.
  `.dev.vars` is read by the runtime and by nothing else.
