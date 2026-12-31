-- customers.own_combo_prices: 1 once the customer's sofa combo prices are its own, so
--   the company-wide rules no longer price its orders (src/api/lib/own-combo-prices.ts).
-- sofa_combo_rules.from_company: 1 on a price copied to a customer from a company-wide
--   rule; it ranks below a price agreed with the customer.
-- Additive and safe to run twice. Record only: the API adds both columns itself before
-- the first company-wide combo change (deploys do not run migrations).
-- Reversal: ALTER TABLE customers DROP COLUMN IF EXISTS own_combo_prices;
--           DELETE FROM sofa_combo_rules WHERE from_company = 1;
--           ALTER TABLE sofa_combo_rules DROP COLUMN IF EXISTS from_company;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS own_combo_prices INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sofa_combo_rules ADD COLUMN IF NOT EXISTS from_company INTEGER NOT NULL DEFAULT 0;
