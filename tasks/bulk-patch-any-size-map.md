# Bulk apply without the 50 cap: map, cost per row, done

Lines are `main` at a2bebc5b9 (2026-12-24). No implementation has been written.

## 1. Map

Sample: tick 386 cards, set due date 2027-01-15.

| # | Box | File:line | Real line | What happens to the sample |
|---|---|---|---|---|
| 1 | The dialogs | `src/pages/production/index.tsx:3343, 7773, 7873, 7940` | `fetch("/api/production-orders/bulk-patch", …)` | 386 `{ poId, jobCardId, dueDate }` in one POST |
| 2 | The cap | `src/api/routes/production-orders.ts:3759` | `if (patches.length > 50) {` | 400 `max 50 patches per batch`, nothing saved |
| 3 | Order of work | `src/api/routes/production-orders.ts:3782` | `const results = await runGroupedInOrder(` | same order: one after another; different orders: side by side |
| 4 | One request per row | `src/api/routes/production-orders.ts:3801` | `` const res = await fetch(`${baseUrl}/api/production-orders/…`) `` | the step a direct call replaces |
| 5 | The save | `src/api/routes/production-orders/_helpers.ts:4539` | `export async function applyPoUpdate(c, id)` | saves one card |
| 6 | Where it gets its input | `src/api/routes/production-orders/_helpers.ts:4562` | `const body = await c.req.json();` | on a direct call this is the whole `{ patches }`, not one row, so the row has to be passed in |
| 7 | Sequence lock | `_helpers.ts:4641`, write guard `:4817` | `const gate = await gateJobCardSequence(db, c, {` | only when the status moves to done |
| 8 | Card write | `_helpers.ts:4812` | `UPDATE job_cards SET` | `dueDate = 2027-01-15` |
| 9 | History row | `_helpers.ts:5061` | `await recordJobCardEvents(` | one `DUE_DATE_CHANGED` per card |
| 10 | Stock, labour, material | `_helpers.ts:5087, 5119, 5142` | `applyWipInventoryChange`, `postJobCardLabor`, `consumeRawMaterialsForJobCard` | completion only |
| 11 | Order roll-up | `_helpers.ts:5195, 5211, 5218, 5268, 5279` | order row, current department, progress, SO/CO status | runs even for a due date |
| 12 | Read-back for the reply | `_helpers.ts:5305` | `const fresh = await fetchPO(db, id);` | bulk-patch throws this away |
| 13 | List cache | `_helpers.ts:5317`, `src/api/lib/po-list-cache.ts:79` | ``await kv.put(`pos:version:${orgId}`, …)`` | same key written once per row |
| 14 | Verify-readback | `src/api/routes/production-orders.ts:3844-3990` | `SELECT … FROM job_cards WHERE id IN (…)` | already one query for every row |

## 2. Cost per row

Counted by running the real route on the test database (one order per card, each on its own sales order).

| Action | DB statements per row | 386 rows, one at a time | At 17 ms each |
|---|---|---|---|
| Due date | 22 | 8,493 | 144 s |
| PIC | 23 | 8,879 | 151 s |
| Completion | 33, more when the BOM has materials | 12,739 | 217 s |

17 ms is prod: 12 `GET /api/production-orders/:id` reads, 5 queries each, 1,013 ms of DB time over 60 queries
(`Server-Timing`, 2026-12-24 15:50 MYT). Reads only; writes were not timed.

Statements on a direct call queue behind each other:

- `src/api/lib/db-pg.ts:97` gives each request one connection (`max: 1`).
- With `prepare: false` (`db-pg.ts:98`) the driver never sends the next query before the last one answers when it has
  parameters (`node_modules/postgres/cf/src/connection.js:176, 240`, v3.4.9).

Today each row is its own request with its own connection, so rows overlap. A direct call alone loses that:
50 due dates = 1,101 statements, about 19 s.

### Against the limits

| Limit | Value | 386 rows, direct call | Source |
|---|---|---|---|
| Browser timeout | 30 s, about 1,764 statements | **over**, all three actions | `src/lib/api-client.ts:45` |
| Worker time per HTTP request | no hard limit | fine | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Worker CPU | 30 s default (paid) | not measured | same page |
| Subrequests | 50 free, 10,000 paid | 0 loopbacks, 386 KV writes | same page |
| Do Hyperdrive queries count as subrequests? | **the docs do not say** | up to 12,739 if they do | Workers + [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) |
| KV writes to one key | 1 per second | **over**, 386 to `pos:version` | [KV limits](https://developers.cloudflare.com/kv/platform/limits/) |
| KV operations per request | 1,000 | 386 | same page |
| Hyperdrive query length | 60 s per statement | fine | Hyperdrive limits |

The Google Sheets copy (`_helpers.ts:5053`) makes no calls on prod: no Sheets secret is set (`wrangler pages secret list`).

## 3. Done

`node --import tsx/esm --test tests/bulk-patch-any-size.test.mjs`

- 8 RED tests: for each of the three actions, 386 cards save in one request with a history row each, and stay within
  882 statements; no loopback; the list-cache version is written once.
- 4 GUARD tests, green today: sequence lock refusal, earlier-then-later step in one save, one bad row fails alone,
  read-only user refused.

RED tests carry a `todo` marker so the commit hook passes; delete `RED` to make them count.

With only the cap lifted, the three "386 save" tests go green and the other five stay red.

882 is half of what fits in 30 s, a margin I chose. For completion it means about 2 statements per card, so the stock,
labour and material posting would have to be grouped too.

`tests/ordered-batch.test.mjs:104` pins `runGroupedInOrder(patches, …)` in the handler; grouped writes may need it changed.

Not covered: Postgres-only SQL, real Hyperdrive, KV throttling, a 386-row run on staging.
