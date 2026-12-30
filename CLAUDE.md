# Hookka ERP — Start Here (read before any task)

> **Open work lives in [`tasks/HANDOFF.md`](tasks/HANDOFF.md)** — its *Master checklist* is the single list of what is in flight, queued, waiting on the owner, and needing his approval. Read it at the start of every session; keep it current in the PR that changes state. Reply to the owner in Chinese.

> **Docs freshness rule (2026-08-13):** every doc under `docs/` carries a
> `Last verified: <date> against <what>` line under its title. **If a doc has no such
> line, or the date is old, treat it as UNVERIFIED and check the code before acting on
> it.** Docs that describe finished work live in `docs/archive/` and are not current.
> When you correct a doc, restamp it.

This repo has a lightweight **ERP Center of Excellence** that keeps work fast / accurate /
low-token. **Before any development task: search, then `Read` only the lines you were pointed to.**

0. **Never read a big doc or a 10k-line file whole.** `node scripts/find-docs.mjs "credit note"` names the
   lines of the docs that speak about it, bug files included (0.3 s; the docs are 4 MB).
   `git grep -n "creditNote" -- src tests` finds code in under a second (measured 2026-12-25, 4,692 tracked
   files). Only a plain `grep -r` is slow: it walks `node_modules`.
1. **Find the code** → [`docs/CODEBASE-MAP.md`](docs/CODEBASE-MAP.md)
   — all 15 modules → pages / routes / tables / tests + a line-range index for the ~30 big
   files. 0.8 MB: reach it through step 0.
2. **How to do it** → [`docs/PLAYBOOKS.md`](docs/PLAYBOOKS.md) — fixed steps for recurring
   tasks (add-a-field, fix-camelCase-read-bug, ship+verify, money field, fix-then-sweep,
   new grid / PDF, touching a monster file).
3. **Avoid the traps** → [`docs/context-packs/HOOKKA-GOTCHAS.md`](docs/context-packs/HOOKKA-GOTCHAS.md) — read before any
   schema / money / SQL / ship work.
3b. **Before fixing ANY bug** → [`docs/BUG-CLASSES.md`](docs/BUG-CLASSES.md) — the recurring
   classes and every known instance. Three classes have each been "fixed" three times because
   each fix repaired only the instance in front of the author. Find your bug's class, fix every
   open row, extend the class test.
4. **How deep to review** → [`docs/DEV-OPERATING-FRAMEWORK.md`](docs/DEV-OPERATING-FRAMEWORK.md)
   — fast-lane vs focused vs deep; the high-risk areas that always need deep review.

5. **Which endpoint** → [`docs/API.md`](docs/API.md) — **generated** from
   `src/api/worker.ts` + `src/api/routes/*.ts` by `node scripts/gen-api-docs.mjs`
   (every mount and handler, plus the exact public/auth surface; no counts here, because
   every branch that bumped them conflicted with every other one).
   **Main owns it:** CI regenerates and commits it after every merge to `main`; a branch
   must not commit it (2026-10-21). To read it fresh on a branch, regenerate locally and
   don't stage it. `--check` tells you if a copy is stale — **it WAS stale
   on `main` on 2026-08-14**, and the committed copy carried four duplicated mount rows with
   two different line sets for the same handlers. Run `--check` before trusting it.

6. **RBAC / permissions work** → [`docs/RBAC-REMEDIATION.md`](docs/RBAC-REMEDIATION.md)
   — the read-authorisation gap, what is already fixed, the per-batch loop, and the two
   fail-open paths in `rbac.ts` that must be closed before any further gate is added.
   Scanner: `node audit-rbac.mjs` (repo root, read-only). **`getOrgId(c)` is multi-tenancy,
   NOT authorisation** — a handler that only calls `getOrgId` is readable by every logged-in
   account of every role.

Doc map: [`docs/DOCS-INDEX.md`](docs/DOCS-INDEX.md). The big picture: [`docs/DEV-EFFICIENCY-SYSTEM.md`](docs/DEV-EFFICIENCY-SYSTEM.md).

## Non-negotiable rules (the ones that bite hardest)
- **build:strict before every push:** `npx tsc -p tsconfig.app.json --noEmit`. The base
  `tsconfig.json` is looser and misses errors this catches. **Measured 2026-08-13: exit 0,
  zero errors** — the old "ignore the 3 jsbarcode / @zxing sandbox errors" carve-out did not
  reproduce on a clean install, so treat any error as yours.
- **Migrations do NOT auto-apply on deploy** — a new column reaches prod ONLY via the runtime
  self-apply (`ALTER TABLE … ADD COLUMN IF NOT EXISTS`, awaited at the top of the POST/PUT
  before the first write). A migration file alone is inert.
- **New DB columns = snake_case** (a camelCase column in route SQL needs a
  `column-rename-map.json` entry or it silently 400s). Read rows dual-keyed:
  `r.camelCase ?? r.snake_case`.
- **Money = integer sen** (RM × 100); use `MoneyInput` / `roundSen`, never floats.
- **CSRF is automatic** — `src/lib/api-client.ts` globally patches `window.fetch` to inject
  `X-CSRF-Token` on every mutating `/api/*` call. No raw fetch is "missing CSRF"; an audit that
  flags "N fetches missing the CSRF token" is ALL false positives — don't add `csrfHeaders()`.
- **QR / sticker URLs encode `window.location.origin`** (the print-time domain); scanning is
  path-based + domain-agnostic but resolves against the DB of whatever site you scan ON.
- **Verify live on prod after every deploy** — read AND write path. Log every bug as its own
  file, `docs/bugs/<BUG-id>.md` (`docs/BUG-HISTORY.md` is the archive), and add a regression test.
- **UI is 100% English.** Bug fixes merge straight to `main`; features go to `staging`.
- **Ship with one command:** put the commit message in `tmp/ship.txt`, then `node scripts/ship.mjs tmp/ship.txt --staging`.
  It repairs line numbers, checks docs and types, commits (the hook runs all tests), pushes, opens the pull request and
  puts the branch on the test site. It never merges into `main`.

## Environment — sandbox / staging / production

**Say which environment every command or query touches, before running it. Every time.**

| | Supabase project ref (in `.env` / GitHub secrets, never in the repo) | Use |
|---|---|---|
| Sandbox | `SUPABASE_SANDBOX_REF` | Where development happens. Seed it; never mind that it is fake. |
| Staging | `SUPABASE_STAGING_REF` (`hookka-erp-staging-sg`, Singapore) | A **production clone**. Read-only confirmation of a finished fix. Never the surface a fix is developed against. Database **and** file storage (`hookka-files` bucket). |
| Production | `SUPABASE_PROJECT_REF` | Never written to from development work. |

**The old Tokyo staging project (`hookka-erp-staging`) is RETIRED** — owner 2026-09-29. Its
database is stale (`file_assets` stops at 2026-09-12) and staging stopped using its storage the
same day. Never query it to answer a question about staging, and never put its ref in a secret.
It used to be listed here as staging, which sent an afternoon of debugging to the wrong database.

Where each half of staging is wired, so this can be re-checked instead of trusted: the
database is the Cloudflare Hyperdrive config `hookka-erp-staging` (bound as
`HYPERDRIVE_STAGING`; its user carries the SG project ref). File storage is the
`SUPABASE_PROJECT_REF` secret on the Pages **Preview** environment — encrypted, so confirm it
from the SG project's Storage logs (an upload from staging shows `ObjectCreated` there; measured
2026-09-29 17:47).

- **The test site cannot reach outside the app**, whatever its settings hold: no email, phone
  notification, company chat, IT Hub (tickets, meetings), HR clock records, Google Sheet or
  System Health counters (`src/api/lib/site-scope.ts`, 2026-12-26). Those features answer
  "not connected" there. A canary is a live site and keeps all of them.
- **Fixes are finished and verified locally first.** Pushing is never a way to get something
  testable — if the only way to try a change is to deploy it, the change is not ready.
- `.dev.vars` holds live credentials. **Never print it, cat it, echo it, paste it into a
  commit, or read it back into a conversation.** Check which project it points at by asking,
  not by dumping the file.
- The repo is **public**: no customer or worker names, real figures, document contents or security findings in
  code, commits, PRs or docs. Treat any credential found in history as burned; see
  `docs/` and the project notes for the rotation checklist.

## NEVER STATE PROD STATE YOU DID NOT MEASURE

**A migration file tells you what happened once. It does not tell you what is true now.**

2026-08-14, the PCB work: an agent wrote *"Live effect today is zero — migration 0136
set `pcb_enabled = FALSE` on every worker, so all resolve to DISABLED."* Measured against
prod: **1 of 42 workers had it TRUE.** Someone turned it on after that migration ran. The
agent had no DB credentials, so it could not have known — and instead of saying so, it
published an inference as a measurement. Had nobody checked, a payslip would have changed
for a real person under a "zero effect" banner.

The rule, and it is cheap:

> **Any claim about the CURRENT state of production is either MEASURED, or it carries the
> word UNMEASURED.** No third option. "The migration set it to X" is a claim about
> history; "it is X today" is a claim about production and needs a query.

**The right shape already exists in-house.** The same day, the leave-entitlement agent
wrote: *"The no-op proof is only half done, and I won't overstate it. The logic is proven
in tests. **Prod impact is UNMEASURED** — the local credential is rotated (`28P01`), so I
could not query the live DB. I shipped `scripts/check-leave-balance-fingerprint.mjs`
instead of guessing; it must be run before deploy."* That is the standard: name the gap,
ship the tool that closes it, refuse to fill it with a plausible number.

**If you have no prod access** (most agents do not): say so, state what you would run, and
leave it for the session that does. **The main session must verify any prod-state claim
before deploying** — this one was caught only because someone re-checked, which is luck,
not process. Related: [[docs/BUG-CLASSES.md]] C15, and BUG-2026-08-13-096 where a
planner's "0 items" meant *cannot see*, not *nothing wrong*.

## Working discipline
- **New worktree:** `node scripts/worktree.mjs new fix/slow-list`, from any checkout: a branch from `origin/main`,
  the packages linked from a worktree with the same `package-lock.json`, git hooks in place, in seconds and without a
  second `node_modules`. No `npm install` needed. In a linked worktree **never run `npm ci`** (it empties the folder
  behind the link; `npm install` is safe). Remove one with `node scripts/worktree.mjs remove <folder>`: it refuses
  while anything in it is not on GitHub. `list` shows all of them.
- Classify each task → use the SMALLEST mode. Don't spawn agents / broad-grep for small fixes.
- **Log every ask from a multi-part message FIRST**, before working: `node scripts/work.mjs new "short title"` makes
  its file in `docs/work/`, one `- [ ]` line per point. `node scripts/work.mjs` lists everything open in a few lines:
  read that at session start and before reporting done, not `docs/WORK-TRACKER.md` (1 MB, the entries from before
  2026-12-25).
- **Update-on-touch:** when you edit a module, refresh its `CODEBASE-MAP` entry as a byproduct,
  and restamp `Last verified:` on any doc whose claims you just changed or re-checked.
  A doc you leave stale is a wrong answer you have shipped to every future session.
- **Except on the conflict magnets (2026-10-21)** — every branch writing at the same spot put
  every other open PR into conflict on every merge to `main`. So on a branch: **never add a
  `Last verified` line** to `docs/CODEBASE-MAP.md`, `docs/modules/*.md` or
  `docs/BUG-HISTORY.md` (CI checks their file:line refs on every PR; say what you verified
  in the commit message); **never commit `docs/API.md`** (main regenerates it after each
  merge); **a new bug is its own file**, made by
  `node scripts/new-bug.mjs "what went wrong" module area`, which picks the number (see `docs/bugs/README.md`).
  `scripts/check-docs-freshness.mjs` fails a PR that does any of these.
