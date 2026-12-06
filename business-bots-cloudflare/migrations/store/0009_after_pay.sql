-- round 8: per-product message sent to the customer right after the receipt is approved (text, or a photo/PDF with the text as caption)
ALTER TABLE customer_products ADD COLUMN after_pay_text TEXT;
ALTER TABLE customer_products ADD COLUMN after_pay_entities TEXT;   -- JSON MessageEntity[] of the text/caption
ALTER TABLE customer_products ADD COLUMN after_pay_file_id TEXT;    -- Telegram file_id of the store bot
ALTER TABLE customer_products ADD COLUMN after_pay_file_type TEXT;  -- 'photo' | 'document'; NULL = text only
