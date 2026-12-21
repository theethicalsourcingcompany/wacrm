-- ============================================================
-- 063_order_details_and_razorpay.sql
--
-- Full two-way order field parity with TESOCO Website plus
-- automated Razorpay Payment Link & UPI QR tracking:
--   - Delivery details (landmark, GPS coordinates, distance, ETA)
--   - Breakdown (subtotal_amount, delivery_fee, payment_ref)
--   - Rider details (driver_name, driver_phone)
--   - Razorpay payment link & single-use UPI QR fields
--
-- Idempotent — safe to run multiple times in Supabase SQL Editor.
-- ============================================================

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivery_landmark TEXT,
  ADD COLUMN IF NOT EXISTS delivery_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS delivery_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS subtotal_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS payment_ref TEXT,
  ADD COLUMN IF NOT EXISTS distance_km NUMERIC(8, 2),
  ADD COLUMN IF NOT EXISTS eta_minutes INTEGER,
  ADD COLUMN IF NOT EXISTS driver_name TEXT,
  ADD COLUMN IF NOT EXISTS driver_phone TEXT,
  ADD COLUMN IF NOT EXISTS payment_link_id TEXT,
  ADD COLUMN IF NOT EXISTS payment_link_url TEXT,
  ADD COLUMN IF NOT EXISTS qr_code_id TEXT,
  ADD COLUMN IF NOT EXISTS qr_image_url TEXT,
  ADD COLUMN IF NOT EXISTS payment_link_sent_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_payment_link_id
  ON orders(payment_link_id)
  WHERE payment_link_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_qr_code_id
  ON orders(qr_code_id)
  WHERE qr_code_id IS NOT NULL;
