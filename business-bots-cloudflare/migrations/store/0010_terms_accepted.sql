-- When the customer pressed «✅ همه موارد بالا را خواندم و می‌پذیرم» before paying (Tehran wall clock).
-- NULL on older orders (before this column existed).
ALTER TABLE orders ADD COLUMN terms_accepted_at TEXT;
