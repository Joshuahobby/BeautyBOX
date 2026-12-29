-- DR-086. Compare complete Kigali weeks with the overlay enabled and disabled.
-- Include every cart (also Buy now and untouched carts). Allow each 24 hours to convert.
-- One row per cart before aggregation, even after multiple attempts. No shopper data leaves SQL.
WITH cohorts AS (
  SELECT c.id, (c.created_at AT TIME ZONE 'Africa/Kigali')::date AS day,
         bool_or(x.id IS NOT NULL) AS started_checkout,
         bool_or(o.paid_at IS NOT NULL AND o.paid_at < c.created_at + interval '24 hours') AS paid
  FROM commerce.carts c
  LEFT JOIN commerce.checkouts x ON x.cart_id = c.id
       AND x.created_at < c.created_at + interval '24 hours'
  LEFT JOIN commerce.orders o ON o.checkout_id = x.id
  WHERE c.created_at >= now() - interval '32 days'
    AND c.created_at < now() - interval '24 hours'
  GROUP BY c.id
)
SELECT day, count(*) AS carts, count(*) FILTER (WHERE started_checkout) AS checkout_carts,
       count(*) FILTER (WHERE paid) AS paid_carts,
       round(100.0 * count(*) FILTER (WHERE paid) / count(*), 2) AS paid_percent
FROM cohorts GROUP BY day ORDER BY day;
