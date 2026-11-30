-- BUG-2026-11-30-622 — READ-ONLY. Lists the supplier_payment GL legs that the
-- old PI "Mark Paid" posted under the PURCHASE INVOICE id instead of the
-- payment no. Supplier Payments › Void cannot reverse these. Run on prod by
-- the owner/admin only; it changes nothing.
--
-- pi_state tells what to look at:
--   PAID       + payment ACTIVE  -> books are right; only the payment list's
--                                   bank column is blank (legs not under payNo).
--   CONFIRMED  + payment VOIDED  -> the void reversed nothing: AP and bank are
--                                   still settled in the GL. Needs a repair.
--   PAID with paid_amount_sen 0  -> a second Mark Paid after such a void.
--   PAID + payment VOIDED, paid = amount -> paid again from Supplier Payments
--                                   after such a void: AP + bank settled twice.
-- Only rows with live (hidden = 0) non-zero AP legs need a repair.
SELECT
  l.org_id,
  pi.id                     AS pi_id,
  pi.pi_no,
  pi.status                 AS pi_state,
  pi.amount_sen,
  pi.paid_amount_sen,
  sp.payment_no,
  sp.date                   AS payment_date,
  COALESCE(dl.state, 'ACTIVE') AS payment_state,
  SUM(l.debit_sen - l.credit_sen) FILTER (WHERE l.account_code = '400-0000' AND l.hidden = 0) AS live_ap_net_sen,
  SUM(l.credit_sen) FILTER (WHERE l.account_code <> '400-0000') AS other_credit_sen,
  COUNT(*)                  AS legs,
  BOOL_OR(l.hidden = 1)     AS any_hidden
FROM ledger_journal_entries l
JOIN purchase_invoices pi ON pi.id = l.source_id
LEFT JOIN supplier_payments sp
  ON sp.purchase_invoice_id = pi.id AND sp.org_id = l.org_id AND sp.notes LIKE 'Auto on PI %'
LEFT JOIN document_lifecycle dl
  ON dl.org_id = l.org_id AND dl.source_type = 'supplier_payment' AND dl.source_id = sp.payment_no
WHERE l.source_type = 'supplier_payment'
GROUP BY l.org_id, pi.id, pi.pi_no, pi.status, pi.amount_sen, pi.paid_amount_sen,
         sp.payment_no, sp.date, dl.state
ORDER BY sp.date NULLS LAST, pi.pi_no;
