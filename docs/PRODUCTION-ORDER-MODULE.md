# Production Order module

Owner, 2026-12-24. Status: being built for staging; nothing goes to main before the owner has tested it there.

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
21. **Two people on a phone report.** The second must pass the same check as if they scanned: punched in and last department scan today here. Labour is shared as usual. No outsource workers.
22. **Overdue** = not finished and past the finish-by date, or past the first delivery when there is none. `/bulk` `due` changes only the production order's date.
23. **On hold** pieces stay on the order and are shown (`heldQty`, `blocked`); a cancelled sales order's unfinished pieces leave it.
24. **Materials before opening** (`/materials`): the MRP plan with the extra pieces added. Slow, so on a button.
