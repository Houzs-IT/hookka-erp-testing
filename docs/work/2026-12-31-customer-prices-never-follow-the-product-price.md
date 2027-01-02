## 🔵 customer prices never follow the product price (owner 2026-12-31, Houzs-IT/hookka-erp-testing#2222)

- [x] Changing a product price, in any way, moves no customer's price; customer prices change on the customer side.
- [x] Assign SKU stores the price of that day as the customer's own.
- [x] Owner gets the list of customer products whose price had already moved, to correct on the customer side.
- [x] Owner decided: sofa combo prices work the same way (next point).
- [x] Changing, adding or removing a company-wide sofa combo price moves no existing customer's set price; it is changed on the customer side.
- [x] Owner is told what an order does with a product not assigned to the customer (it uses the product price).
- [x] Owner decided: a product not assigned to the customer stays orderable at the product price.
- [x] Changing or removing a company-wide option price (heights, specials) moves no existing customer's surcharge; it is changed on the customer side.
