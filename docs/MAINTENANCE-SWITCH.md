# Maintenance switch

> **Last verified: 2027-01-01** against `src/api/lib/system-upgrade*.ts`, `functions/api/[[route]].ts`, `src/components/system-upgrade/` and the tests `tests/system-upgrade*.test.mjs`. The screens were driven in a headless browser over a built copy with an invented server. Not tried: a real maintenance with the IT Hub, the real key store, a real iPhone.

Maintenance means that **we** cannot use or change the system. What others send us is still received. The switch is in the IT Hub, one per system; this system only asks the hub and does what it says. Off, it changes nothing.

## What happens

| When | People | Server |
|---|---|---|
| Days ahead | Signed-in staff see one line with the day and time; OK hides it for the day, and it shows again in the last hour | nothing changes |
| 15 minutes before | "Save your work now", with the minutes left | nothing changes |
| At the time | A full cover with the logo and the time it should open. Typed text stays behind it. Back and Escape do nothing | timed jobs pause |
| 90 seconds later | | everything of ours is refused: 503, code `SYSTEM_UPGRADE` |
| Opening | The cover goes by itself; questions the page asked meanwhile get their answers | kept items go back within about 5 minutes |

The hub cannot be reached: the system stays as it is. A new server that has never heard from the hub waits for it at most 1.5 seconds, once; a save waits at most once in 90 seconds. A planned closing that the hub did not confirm in the 5 minutes before it does not close the system.

## What is received while closed

| What | What happens |
|---|---|
| Mail through the Email Worker | kept, encrypted; put back with the time it came |
| Mail through `mail-sync` | refused; the mail stays in the mailbox and every run posts the last 3 days again (header `x-sent-again`). Limit: a closing longer than 3 days |
| News from the IT Hub about a ticket | kept; the bell shows the time it came |
| Customer survey replies | kept; the customer sees the usual thank-you. At most 500 per server process |
| Guest booking of a meeting room | stays open: it lives in the IT Hub |
| `/api/health`, `/api/pg-ping`, `/api/system-upgrade` | stay open |
| Clock in / out | refused; one line with the time for HR: Attendance, "Pressed during maintenance" |
| Scans (job card, rack, driver and sticker pages), saves, the AI connector, Google Sheets, sign-in checks of Houzs Connect | refused in plain words |
| Edits in the production Google Sheet | refused; the sheet's script neither sends them again nor tells anybody: do not edit the sheet during maintenance |

Kept items go back one by one, oldest first, then the jobs. After three failed tries an item goes to the list "Arrived during maintenance, not saved yet" in Mail Center (Super Admin).

## Timed jobs

`src/api/lib/system-upgrade-jobs.ts` says for each job: **repeats** (the next run does the work), **kept** (written down once and run after the opening: auto clock-out, floor history, payroll drafts, QC slots, nightly rebuilds), **late** (clock reminders: left out), **byHand** (refused). A new timed job without a rule fails `tests/system-upgrade-jobs.test.mjs`.

The timer and the workflows get 200 with `paused` or `held`. The catch-up rides on `/api/internal/process-email-outbox`, sent every 5 minutes by `agent-heartbeat-worker`, which needs no release for this. If that timer stops, GitHub's own schedule sends the same call, later. The test site has no timer: there mail, news and surveys go back when the hub asks `?detail=1`, and kept jobs need that call by hand.

## Settings

| Name | Where | What |
|---|---|---|
| `SYSTEM_UPGRADE_CODE` | `wrangler.toml` `[vars]` | `HK`. The test site and a developer's computer become `HK-TEST` by themselves; `canary-*` counts as live |
| `SYSTEM_UPGRADE_HOLD_KEYS` | Pages secret, Production **and** Preview | `1:<32 random bytes, base64>`. Without it nothing can be kept and `?detail=1` answers `ready: false`. The same when the key store does not answer. New key: add `,2:<...>` behind the old one, keep the old one until nothing waits |
| `SYSTEM_UPGRADE_FORCE_OPEN_UNTIL` | by hand, emergency only | a time at most 24 hours ahead. Opens this system whatever the hub says |

Everything is stored in the key store `SESSION_CACHE` under `system-upgrade/<code>/` (behind the prefix of the site, `src/api/lib/site-scope.ts`), because the database may be what is being worked on.

## Status address

`GET /api/system-upgrade` answers the state; with `?detail=1` also `ready`, `missing`, `held`, `failed` (counts only). The IT Hub reads it before it lets anybody switch on.
