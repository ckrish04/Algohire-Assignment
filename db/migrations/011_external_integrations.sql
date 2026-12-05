ALTER TABLE applicants
  ADD COLUMN phone TEXT
  CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{7,14}$');

ALTER TABLE payments
  ADD COLUMN razorpay_order_id TEXT UNIQUE,
  ADD COLUMN amount_paise INTEGER
  CHECK (amount_paise IS NULL OR amount_paise >= 100);
