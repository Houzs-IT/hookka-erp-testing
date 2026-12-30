# Repair: complete partial-scanned job cards (2026-12-26)

> **Last verified: 2026-12-26 on branch `fix/backfill-partial-scans` (to `main`)**: written with the endpoint, workflow and pins it describes; dry-run output shape read from the code.

Owner: 「以前旧卡 scan 到一半了，你帮我全部 mark complete 掉，就不需要 office 去弄」。

Until the one-sticker rule (PR #1984), a piece-QR scan completed one piece, so a
two-piece card someone scanned once sat at "1/2" forever unless the office
stamped it. This repair completes every such card the way the scan itself now
would.

## What it does
- Selects job cards not COMPLETED/TRANSFERRED/CANCELLED that have at least one
  scanned piece (a `piece_pics` row with a PIC1).
- Completes each through the scan's own machinery — `rollupScannedCard` +
  WIP/labour/material cascade + scan events — **dated the Malaysia day of the
  earliest scanned piece** (borrowed, never today).
- The hold flag lives on the SALES order (production_orders has no such
  column) — the selection LEFT JOINs sales_orders; a held or cancelled
  order is skipped and listed.
- Leaves blank pieces blank; skips and lists cards with no scan at all
  (records are backfilled, never invented), and cancelled / on-hold orders.

## How it runs
`POST /api/internal/complete-partial-scans` (CRON_SECRET, pre-auth list) —
dry-run by default; `{"apply":true}` writes. Dispatch via the
`Complete partial-scanned job cards` workflow (never scheduled): dry-run on
prod → the owner reads the list → his word → re-dispatch with apply=true.
Public logs print counts only (scripts/ci/log-safe-body.jq).

Pins: `tests/complete-partial-scans.test.mjs`.
