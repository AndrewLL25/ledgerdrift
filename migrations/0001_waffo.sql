-- Cloudflare D1 schema for Waffo Pancake webhook idempotency and UseLedgerDrift License Keys
-- Already applied to production D1 database: ledgerdrift-waffo (bd392a9c-3cc1-490c-8739-e32ce3407f9b)

CREATE TABLE IF NOT EXISTS waffo_webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_id TEXT NOT NULL,
  order_id TEXT,
  received_at TEXT NOT NULL,
  UNIQUE(store_id, mode, event_type, event_id)
);

CREATE TABLE IF NOT EXISTS waffo_licenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout_ref TEXT UNIQUE,
  order_id TEXT UNIQUE NOT NULL,
  store_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  buyer_email TEXT,
  plan_key TEXT NOT NULL,
  tier TEXT NOT NULL,
  license_key TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  product_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_waffo_licenses_ref ON waffo_licenses(checkout_ref);
CREATE INDEX IF NOT EXISTS idx_waffo_licenses_key ON waffo_licenses(license_key);
CREATE INDEX IF NOT EXISTS idx_waffo_licenses_email ON waffo_licenses(buyer_email);
