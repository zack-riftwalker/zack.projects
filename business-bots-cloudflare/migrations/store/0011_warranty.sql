-- round 9: warranty options per product. Purely additive (new table + two nullable columns); no existing row is touched.
-- An option is the FULL price of the product WITH that warranty (Toman, typed by the owner). «بدون گارانتی» is the
-- product's own price and is never stored here.
CREATE TABLE IF NOT EXISTS product_warranties (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id     INTEGER NOT NULL,
  days           INTEGER NOT NULL,
  price          INTEGER NOT NULL,
  is_recommended INTEGER NOT NULL DEFAULT 0,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now', '+03:30'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_product_warranties_days ON product_warranties(product_id, days);

-- What the customer chose (NULL = no warranty option). orders.warranty_days / warranty_expires_at already exist
-- (the delivered-order warranty clock); at confirmation the chosen days are copied into warranty_days, so the clock,
-- the «🛠 مشکل دارم» button and «سفارش‌های من» work unchanged.
ALTER TABLE orders ADD COLUMN warranty_option_days INTEGER;
ALTER TABLE orders ADD COLUMN warranty_option_price INTEGER;
