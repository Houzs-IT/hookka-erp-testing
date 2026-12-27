# Production Order module

> **Last verified: 2026-12-25** against `src/lib/production-orders-switch.ts` and `src/api/routes/work-orders.ts`

Owner, 2026-12-24. Status: on the test site only. The code ships to main switched off (`src/lib/production-orders-switch.ts`) until the owner has tested it.

## What the owner asked for
- One module where production orders are opened. Three ways in: from the WIP need in MRP, from Print Schedule with Mark Sent, and by hand in bulk (30 or 50 at once).
- MRP shows, per department: what the orders need, less stock, less what is already on a production order. The rest still has to be ordered.
- More than the orders need may be made. The extra goes to WIP stock and the next order that fits is completed from it by itself.
- One barcode on the production order. Scanning it completes the same steps on the production schedule.
- Hard binding: Fab Cut, Fab Sew and Fibre belong to their order. Soft binding: the others follow stock.

## Names
An order line's record in `production_orders` keeps its name and number (SO-2612-001-01). The new document is stored in `work_orders`, is shown as "Production Order", and is numbered `PRD-YYMM-NNN`.

## Rules
1. **One department per production order.** It is what one department prints and is given.
2. **Lines.** A line is one kind of piece. Each piece on it is one job card: a customer order's own card, or a card of a stock order (`SOH-`, `is_stock`) for the extra pieces. No second record of progress is kept: done = its job cards that are COMPLETED or TRANSFERRED.
3. **A job card is on at most one open production order.** A database unique index enforces it. Cancelling a production order frees its unfinished cards.
4. **Binding.** `HARD = FAB_CUT, FAB_SEW, FIBRE`. Upholstery and Packing are tied to the order too, because the fabric is on. Soft = WOOD_CUT, FRAMING, WEBBING, FOAM_CUTTING, FOAM. Extra pieces are allowed only in soft departments. The set is defined once.
   Same idea as Houzs ERP: bedframes and sofas are bound to their own PO, standard mattresses are pooled, oldest need first.
5. **Extra pieces** become stock orders built like today's Create Stock PO: one per piece, only that part's cards, and only up to the department ordered. Earlier steps show as need in MRP. If earlier pieces are in stock, they are used, as for a customer order.
6. **Finishing an extra piece** puts it into spare WIP stock through the existing spare WIP store. Then waiting customer orders are offered it: earliest delivery date first, the same fit rules (`spareFits`). A part whose card is already Sent, on an open production order, or started is not touched, because the floor is making it.
7. **Completing from stock** marks the steps complete, and that is what releases the lock. The lock itself does not change. The card shows it came from stock, and who made the piece and when; it never counts as that worker's output twice.
8. **Print with Mark Sent** puts the printed cards that are not yet on a production order on a new one, marks it sent and prints its number. Printing again keeps the number. Printing without Mark Sent opens nothing. Clicking the Sent box by hand works as today and opens nothing.
9. **Scan.** The production order barcode opens the order on the phone; a line barcode opens that line. The worker says how many were finished; that many cards complete, earliest delivery date first, through the existing scan completion, so the lock, material, labour and worker rules all apply. Cards held by the lock are refused with the reason. Today's order barcodes keep working.
10. **Raw materials.** Opening a production order shows whether its materials are in stock, on a purchase order or short, and links to Proceed PO. It informs and never blocks.
11. **Cancelled or on-hold orders** never receive stock and are never completed by a scan.
12. **Unchanged:** the P&L method for WIP and finished goods.
13. **One order, one department** (owner 2026-12-24), as a purchase order has one supplier. Creating for several departments at once opens one order for each.
14. **Everything works in bulk** (owner 2026-12-24): create, print, mark sent, cancel (`/bulk`, up to 100, each order on its own), and one scan can report many lines, each with its own count.
15. **An order edit that would rebuild or remove cards on an open production order is refused** and names it, with the cards (`held`), so the screen can take just those pieces off and save. Price and date edits still save. An order with a started or finished step cannot be edited at all, as before.
16. **Stock is offered when it comes in, from anywhere** (stock-in, stock count, undo, cancel), and when an order becomes free to take it. Customers by delivery date first, extra pieces last, never back to the production order that just gave it up.
17. **A cancelled extra piece** keeps the furthest finished step of each branch as WIP stock. It cannot be reopened. A production order with nothing unfinished cannot be cancelled.
18. **A phone report** saves its plain pieces in one transaction; the unusual ones go one by one. If time runs out, the answer says what is left.
19. **Pieces can be taken off** an open order (`/reduce`): a lower total per line (extras first, then the latest delivery) or chosen cards. Finished pieces stay, a set is one card and is never split, and a piece being reported on a phone is refused. The piece is needed again and may take stock at once. With nothing left the order is cancelled. More pieces = a new order.
20. **The office can finish pieces** on the order with a date, PIC 1 and an optional PIC 2 (`/complete`), by the production sheet's rules. The people need not be at the department now. Several orders: one call per order; phones and offices at the same moment share the card claims, so no piece is counted twice.
21. **Two people on a phone report.** The second must have worked here today: punched in with the last department scan here, or punched out after working here. (The person who scans needs no punch, owner 2026-12-27.) Labour is shared as usual. No outsource workers.
22. **Overdue** = not finished and past the finish-by date, or past the first delivery when there is none. `/bulk` `due` changes only the production order's date.
23. **On hold** pieces stay on the order and are shown (`heldQty`, `blocked`); a cancelled sales order's unfinished pieces leave it.
24. **Materials before opening** (`/materials`): the MRP plan with the extra pieces added. Slow, so on a button.
25. **Extra pieces are only made when the person saw them.** A need-list line says how many of its pieces go to stock (`stockQty`). When the server finds more, because another production order took the pieces first, it refuses and names that order.

## Swap and damaged pieces
Owner 2026-12-24. Code: `src/api/lib/order-pieces.ts`, `/api/order-pieces`, types in `src/lib/order-piece-types.ts`. Only Wood Cut, Foam Cutting, Foam Bonding, Framing and Webbing. Many at once, all or nothing, with a reason per line.

**Swap: give a finished piece of order A to order B.**
- A keeps its pieces when its delivery is within 5 days (today + 5 included) or late. The earlier of the customer's date and Hookka's date counts; no date = allowed. Also refused: a later step has started, on a delivery order, from dead stock, at an outsource worker, service order, an extra piece, or earlier steps that include fabric work (a headboard's Foam Bonding).
- B must be open, not on hold, not started at that step or later, and the piece must fit by the dead stock rules.
- The step lock is checked on both orders as they will be: a piece finished ahead of its earlier steps is refused.
- The two orders **exchange** what is recorded on the piece's steps: who, when, minutes, labour rows. Nothing is added, so nothing is lost or counted twice. A step B had already finished goes to A, and must fit A.
- Material: the mark and the issue rows go with the piece. B takes nothing for it; A takes material when it makes its piece again. B therefore carries what was really used, also when the two orders list different material. If the issue rows cannot be told apart, the cost stays on A. Orders issued as a whole in the old way keep their marks: each order still takes one piece's material.
- Production order: A's card takes B's place, so the quantity stays. If the two codes differ, or A's card was on that order before, the swap is refused and names the order.
- The sticker on the piece still names order A. It must be relabelled.

**Damaged: a stock adjustment OUT with reason DAMAGED on an order's finished piece** (`jobCardId` on a `/api/stock-adjustments/wip-bulk` line). The whole card is written off, not part of it. A piece a later step has used is refused, and the message says which step to pick.
- The piece leaves WIP, does not enter dead stock, and its steps are needed again. Its old production order stays finished; the new piece goes on a new one.
- Material and labour of the first piece stay on the order; making it again adds both again.
- Numbers for the worker: the labour ledger keeps both pieces. **Output and efficiency read the job card, so the first piece drops out of them** and the remake counts for whoever makes it. Who made the first piece, when and the minutes are kept in `job_card_events` (`COMPLETED_DATE_CLEARED`, reason `DAMAGED`).

Two traps: a card put back needs a `wip_cascade_log` row, or its next completion is taken for a replay and adds no WIP; an order with issued material but no mark counts as fully issued, so a mark that leaves must leave another behind.

## Stock in and out (owner 2026-12-24)
- **WIP in:** spare pieces go to open orders by earliest expected date. **WIP out** is the mirror: spare pieces first, then pieces of orders, latest delivery proposed first; the steps go back and the piece is given to nobody. `POST /api/stock-adjustments/wip-out-orders` lists the orders to pick from.
- **Finished goods in** (`src/api/lib/fg-offer.ts`): open orders with exactly that build get the piece when nothing was made for them and their Fabric Cutting is not Sent. Sent in other departments does not matter, and pieces it has on a production order come off it (print that one again). A sofa set is given whole or not at all. The order's own production order is cancelled; release or cancel sends the piece back and builds it again.
- **Finished goods out** takes the exact build from the shelf. Pieces an order owns: release them first.
- **MRP, WIP to Make:** tick rows to fill or share them. "Share ticked between 2 orders" gives two production orders, each with its own barcode; without it, two people can scan the same barcode and each report their own count.
- A line merges every order that needs the same piece, whatever the date. "Orders due up to" counts only the orders due by that day. A line leaves the list once nothing is left to order; a tick shows the rest.
- **Production date** (`due_date`) = the day the department is to make the order. Changed in the list, on the order, or in bulk; the schedule's own dates stay.
