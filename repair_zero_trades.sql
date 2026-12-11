-- Herstel trades die door de tracker-bug ten onrechte als "dicht, 0.00" zijn weggeschreven.
-- Zet ze terug op 'open'; de nieuwe tracker haalt dan de echte exit-deal op en sluit ze correct.
-- Veilig om te herhalen: staat er al een echte uitkomst, dan herberekent de tracker dezelfde waarde.
--
-- 1. EERST bekijken wat er geraakt wordt:
SELECT c.order_id, c.slot_id, o.mt5_symbol, o.action, o.volume, c.profit, c.r_multiple, c.close_reason
  FROM closes c JOIN orders o ON o.id = c.order_id
 WHERE c.profit = 0;

-- 2. Dan terugzetten (draai dit alleen als de lijst hierboven klopt):
WITH d AS (
  DELETE FROM closes WHERE profit = 0 RETURNING order_id
)
UPDATE orders SET status = 'open' WHERE id IN (SELECT order_id FROM d);
