-- Groups the store catalog into three cards: ChatGPT, Gemini, Notion (one card per group, options chosen inside).
-- REVIEW, then run ONCE against the store DB after a backup (npm run db:backup). It is idempotent: running it again
-- changes nothing more.
--
--   wrangler d1 execute STORE_DB --remote --file=scripts/groups_gpt_gemini_notion.sql
--
-- What it does (and nothing else):
--   1. INSERTs the groups that do not exist yet: «ChatGPT» and «Notion» (new ids), and «Gemini» with id 1 only if no
--      group has id 1 (production already has it — it is reused, its name/sort_order are NOT touched).
--   2. UPDATEs group_id, option_label and sort_order — and no other column (price, name, is_available, ... stay) — of
--      exactly these products: 1, 4, 7 (ChatGPT) · 9, 8, 2, 5, 6 (Gemini) · 3 (Notion).
-- sort_order inside a group = the order the options are listed (the unavailable Gemini options come last).
-- Group order on the shelf is by group sort_order, then smallest product id: ChatGPT (1), Gemini (2), Notion (3).
-- NOTE: products keep their current `name` (shown in receipts/orders); a later «rename group» in the bot rewrites the
-- names of all its options to «group — label».

-- 1. groups ------------------------------------------------------------------------------------------------------
INSERT INTO product_groups (name)
SELECT 'ChatGPT' WHERE NOT EXISTS (SELECT 1 FROM product_groups WHERE name = 'ChatGPT');

INSERT INTO product_groups (name)
SELECT 'Notion' WHERE NOT EXISTS (SELECT 1 FROM product_groups WHERE name = 'Notion');

INSERT INTO product_groups (id, name)
SELECT 1, 'Gemini' WHERE NOT EXISTS (SELECT 1 FROM product_groups WHERE id = 1);

-- 2. options -----------------------------------------------------------------------------------------------------
-- ChatGPT
UPDATE customer_products SET group_id = (SELECT MIN(id) FROM product_groups WHERE name = 'ChatGPT'), option_label = 'پلاس اکانت آماده · یک‌ماهه', sort_order = 10 WHERE id = 1;
UPDATE customer_products SET group_id = (SELECT MIN(id) FROM product_groups WHERE name = 'ChatGPT'), option_label = 'اشتراکی ۴ نفره',                 sort_order = 20 WHERE id = 4;
UPDATE customer_products SET group_id = (SELECT MIN(id) FROM product_groups WHERE name = 'ChatGPT'), option_label = 'Business · دعوت به ورک‌اسپیس',   sort_order = 30 WHERE id = 7;

-- Gemini (existing group id 1)
UPDATE customer_products SET group_id = 1, option_label = 'پرو · ۳ ماهه',       sort_order = 10 WHERE id = 9;
UPDATE customer_products SET group_id = 1, option_label = 'پرو فمیلی · ۳ ماهه', sort_order = 20 WHERE id = 8;
-- unavailable (stay unavailable: is_available is not touched). VERIFY these three labels against the products' names:
UPDATE customer_products SET group_id = 1, option_label = 'پرو · ۱۸ ماهه', sort_order = 30 WHERE id = 2;
UPDATE customer_products SET group_id = 1, option_label = 'پرو · ۲ ساله',  sort_order = 40 WHERE id = 5;
UPDATE customer_products SET group_id = 1, option_label = 'پرو · ۱ ساله',  sort_order = 50 WHERE id = 6;

-- Notion
UPDATE customer_products SET group_id = (SELECT MIN(id) FROM product_groups WHERE name = 'Notion'), option_label = 'نوشن AI · سه‌ماهه', sort_order = 10 WHERE id = 3;

-- Check afterwards:
--   SELECT p.id, p.name, p.price, p.is_available, p.group_id, g.name AS grp, p.option_label, p.sort_order
--   FROM customer_products p LEFT JOIN product_groups g ON g.id = p.group_id WHERE p.id IN (1,2,3,4,5,6,7,8,9) ORDER BY g.id, p.sort_order;
