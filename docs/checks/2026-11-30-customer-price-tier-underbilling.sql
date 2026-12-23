-- ===========================================================================
-- 2026-11-30 — customer price / fabric tier: past under- and over-billing
-- READ-ONLY. SELECTs only. Counts + sums in sen, no customer names.
-- Context: BUG-2026-11-30-640 (server ignored the fabric tier), -641 (CO
-- ignored customer prices), -644 (bedframe Price 3 now charged).
--
-- What it estimates, per document type (SO / CO), cancelled + service orders
-- excluded, priced "as of" the order date (company_so_date / company_co_date,
-- else created_at) the same way the resolver does:
--   1. P3-fabric bedframe lines billed below Price 3 (= Price 2 x 1.10)
--   2. P1-fabric bedframe lines whose base differs from Price 1
--   3. sofa lines whose base differs from the (seat height, tier) cell
-- "Expected" = the customer's own price (customer_product_prices newest row
-- <= order date, else customer_products columns; NULL inherits master), else
-- the effective-dated master (product_prices newest row <= order date, else
-- products columns). diff_sen = (expected - stored base) x quantity:
-- positive = under-billed, negative = over-billed.
--
-- Verified against migrations-postgres: sales_orders(company_so_date,
-- created_at, status, customer_id, is_service_order [0134]),
-- sales_order_items(sales_order_id, product_id, item_category, fabric_code,
-- size_code, size_label, quantity, base_price_sen) [0001],
-- consignment_orders / consignment_order_items [0064] (same columns,
-- company_co_date), customer_products [0035], customer_product_prices [0036],
-- product_prices [0066], products(base_price_sen, price1_sen,
-- seat_height_prices) [0001], fabric_trackings(fabric_code, price_tier
-- [0001], sofa_price_tier, bedframe_price_tier [0069]).
-- NOT verified (could not run against prod from this branch):
--   * that every seat_height_prices value is a JSON array (guarded by a regex
--     so a malformed row is skipped rather than failing the query);
--   * consignment_orders has no service-order flag (none found in 0064).
-- Caveats: (a) sofa lines in a combo set were legitimately renegotiated DOWN
-- by the combo pass, so check 3 "over-billed"/"under-billed" both include
-- intended combo pricing — read it as an upper bound; (b) when a customer had
-- no own price, a typed price that differs from master is intended from
-- 2026-11-30 (BUG-2026-11-30-647) but counted here.
-- ===========================================================================

WITH lines AS (
  SELECT 'SO' AS doc, soi.id, soi.product_id, so.customer_id, soi.item_category,
         soi.fabric_code, soi.size_code, soi.size_label,
         COALESCE(soi.quantity, 0) AS quantity, soi.base_price_sen,
         LEFT(COALESCE(NULLIF(so.company_so_date, ''), so.created_at), 10) AS as_of
    FROM sales_order_items soi
    JOIN sales_orders so ON so.id = soi.sales_order_id
   WHERE so.status <> 'CANCELLED'
     AND COALESCE(so.is_service_order, FALSE) = FALSE
  UNION ALL
  SELECT 'CO', coi.id, coi.product_id, co.customer_id, coi.item_category,
         coi.fabric_code, coi.size_code, coi.size_label,
         COALESCE(coi.quantity, 0), coi.base_price_sen,
         LEFT(COALESCE(NULLIF(co.company_co_date, ''), co.created_at), 10)
    FROM consignment_order_items coi
    JOIN consignment_orders co ON co.id = coi.consignment_order_id
   WHERE co.status <> 'CANCELLED'
),
priced AS (
  SELECT l.*,
         COALESCE(mp.base_price_sen, p.base_price_sen)         AS m_base,
         COALESCE(mp.price1_sen, p.price1_sen)                 AS m_p1,
         COALESCE(mp.seat_height_prices, p.seat_height_prices) AS m_seat,
         CASE WHEN cpp.id IS NOT NULL THEN cpp.base_price_sen     ELSE cp.base_price_sen     END AS c_base,
         CASE WHEN cpp.id IS NOT NULL THEN cpp.price1_sen         ELSE cp.price1_sen         END AS c_p1,
         CASE WHEN cpp.id IS NOT NULL THEN cpp.seat_height_prices ELSE cp.seat_height_prices END AS c_seat,
         CASE WHEN l.item_category = 'BEDFRAME'
              THEN COALESCE(ft.bedframe_price_tier, ft.price_tier, 'PRICE_2')
              ELSE COALESCE(ft.sofa_price_tier, ft.price_tier, 'PRICE_2') END AS tier,
         COALESCE(
           CASE WHEN l.size_code  ~ '^[0-9]+(\.[0-9]+)?$' THEN l.size_code END,
           CASE WHEN REPLACE(l.size_label, '"', '') ~ '^[0-9]+(\.[0-9]+)?$'
                THEN REPLACE(l.size_label, '"', '') END
         ) AS seat
    FROM lines l
    JOIN products p ON p.id = l.product_id
    LEFT JOIN LATERAL (
      SELECT x.* FROM product_prices x
       WHERE x.product_id = p.id AND x.effective_from <= l.as_of
       ORDER BY x.effective_from DESC, x.created_at DESC LIMIT 1
    ) mp ON TRUE
    LEFT JOIN customer_products cp
      ON cp.customer_id = l.customer_id AND cp.product_id = l.product_id
    LEFT JOIN LATERAL (
      SELECT y.* FROM customer_product_prices y
       WHERE y.customer_product_id = cp.id AND y.effective_from <= l.as_of
       ORDER BY y.effective_from DESC, y.created_at DESC LIMIT 1
    ) cpp ON TRUE
    LEFT JOIN LATERAL (
      SELECT f.* FROM fabric_trackings f WHERE f.fabric_code = l.fabric_code LIMIT 1
    ) ft ON TRUE
),
eff AS (
  SELECT pr.*,
         COALESCE(c_base, m_base) AS e_base,
         COALESCE(c_p1, m_p1)     AS e_p1,
         CASE WHEN COALESCE(c_seat, m_seat) ~ '^\s*\['
              THEN COALESCE(c_seat, m_seat)::jsonb END AS e_seat
    FROM priced pr
),
expected AS (
  SELECT e.doc, e.item_category, e.tier, e.quantity, e.base_price_sen,
         CASE
           WHEN e.item_category = 'BEDFRAME' AND e.tier = 'PRICE_3'
             THEN ROUND(e.e_base * 11 / 10.0)::bigint
           WHEN e.item_category = 'BEDFRAME' AND e.tier = 'PRICE_1'
             THEN COALESCE(NULLIF(e.e_p1, 0), e.e_base)
           WHEN e.item_category = 'SOFA' THEN COALESCE(
             (SELECT (c->>'priceSen')::bigint
                FROM jsonb_array_elements(e.e_seat) WITH ORDINALITY AS t(c, n)
               WHERE REPLACE(c->>'height', '"', '') = e.seat
                 AND COALESCE(c->>'tier', 'PRICE_2') = e.tier
               ORDER BY n LIMIT 1),
             (SELECT (c->>'priceSen')::bigint
                FROM jsonb_array_elements(e.e_seat) WITH ORDINALITY AS t(c, n)
               WHERE REPLACE(c->>'height', '"', '') = e.seat
               ORDER BY n LIMIT 1))
         END AS expected_sen
    FROM eff e
)
SELECT doc,
       CASE WHEN item_category = 'BEDFRAME' AND tier = 'PRICE_3' THEN '1 bedframe P3 base <> Price 3'
            WHEN item_category = 'BEDFRAME' AND tier = 'PRICE_1' THEN '2 bedframe P1 base <> Price 1'
            ELSE '3 sofa base <> (height, tier) cell' END                     AS bucket,
       COUNT(*)                                                               AS lines,
       SUM(CASE WHEN expected_sen > base_price_sen THEN 1 ELSE 0 END)         AS under_billed_lines,
       SUM(CASE WHEN expected_sen > base_price_sen
                THEN (expected_sen - base_price_sen) * quantity ELSE 0 END)   AS under_billed_sen,
       SUM(CASE WHEN expected_sen < base_price_sen THEN 1 ELSE 0 END)         AS over_billed_lines,
       SUM(CASE WHEN expected_sen < base_price_sen
                THEN (base_price_sen - expected_sen) * quantity ELSE 0 END)   AS over_billed_sen
  FROM expected
 WHERE expected_sen IS NOT NULL
   AND expected_sen <> base_price_sen
   AND ( (item_category = 'BEDFRAME' AND tier IN ('PRICE_1', 'PRICE_3'))
      OR  item_category = 'SOFA')
 GROUP BY 1, 2
 ORDER BY 2, 1;
