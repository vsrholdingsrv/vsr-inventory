-- VSR Inventory — PostgreSQL schema
-- Ledger-based convenience-store inventory for Verifone Commander stores.
--
-- GOLDEN RULE (enforced by design, not just convention):
--   on-hand stock is NEVER stored as a column. For any (store_id, product_id),
--     on_hand = SUM(movements.qty_delta)
--   The view `store_product_on_hand` below is the single place that computes it.
--   Movements are append-only: an UPDATE/DELETE on `movements` is blocked by
--   trigger (see bottom of this file). Corrections go in as new movements
--   (type 'count-correction'), never by editing history.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- stores
CREATE TABLE IF NOT EXISTS stores (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,          -- e.g. 'STORE-001'
  name          TEXT NOT NULL,                 -- e.g. 'BNK Oil — Commerce Township'
  city          TEXT,
  state         TEXT,
  address       TEXT,
  is_home       BOOLEAN NOT NULL DEFAULT FALSE, -- home / first store
  register_id   TEXT,                          -- Commander register id, when known
  pricing_method TEXT NOT NULL DEFAULT 'markup' CHECK (pricing_method IN ('markup', 'gross_margin')),
  pricing_pct NUMERIC(6,2),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -------------------------------------------------------------- products
CREATE TABLE IF NOT EXISTS products (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  barcode     TEXT NOT NULL UNIQUE,            -- UPC/EAN as printed on the pack
  name        TEXT NOT NULL,
  category    TEXT,                            -- e.g. 'Beverage', 'Snack', 'Tobacco'
  cost_cents  INTEGER NOT NULL CHECK (cost_cents >= 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -------------------------------------------------------- product_stores
-- Per-store shelf price, target margin and par (reorder-to) level.
-- price_cents here is the shelf price; margin_pct is the target margin used
-- when repricing from cost via priceFromCost(). They need not reconcile
-- exactly for demo SKUs (shelf prices were set by the store, not by formula).
CREATE TABLE IF NOT EXISTS product_stores (
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  margin_pct  NUMERIC(6,2) NOT NULL DEFAULT 30 CHECK (margin_pct >= 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  par_qty     INTEGER NOT NULL DEFAULT 0 CHECK (par_qty >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, product_id)
);

-- -------------------------------------------------------------- movements
-- Append-only inventory ledger. Every stock change is a row here.
-- qty_delta: positive = stock in, negative = stock out.
CREATE TABLE IF NOT EXISTS movements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN (
                  'receive', 'sale', 'waste', 'damage', 'expired',
                  'shrinkage', 'transfer-out', 'return', 'count-correction'
                )),
  qty_delta   INTEGER NOT NULL CHECK (qty_delta <> 0),
  cost_cents  INTEGER CHECK (cost_cents IS NULL OR cost_cents >= 0),
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_movements_store_product
  ON movements (store_id, product_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_created_at ON movements (created_at);

-- Append-only enforcement: history is never edited, only corrected
-- by a new 'count-correction' movement.
CREATE OR REPLACE FUNCTION forbid_movement_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'movements is append-only: post a count-correction instead of editing history';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_movements_no_update ON movements;
CREATE TRIGGER trg_movements_no_update
  BEFORE UPDATE OR DELETE ON movements
  FOR EACH ROW EXECUTE FUNCTION forbid_movement_mutation();

-- -------------------------------------------------------- pos_transactions
-- One row per POS sale transaction. transaction_id is UNIQUE so a retried
-- or replayed Commander transaction can never double-post sales.
CREATE TABLE IF NOT EXISTS pos_transactions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id TEXT NOT NULL UNIQUE,        -- Commander transaction id
  store_id       UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  register_id    TEXT,
  total_cents    INTEGER NOT NULL CHECK (total_cents >= 0),
  source         TEXT NOT NULL DEFAULT 'commander-simulated',
  occurred_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_transactions_store_created
  ON pos_transactions (store_id, created_at);

-- -------------------------------------------------------------- pos_events
-- Per-line POS outcomes that need a human look: a scanned UPC with no
-- catalog match, or a line whose qty exceeds on-hand (blocked, never
-- allowed to drive stock negative). The sale line is NOT posted in
-- those cases; the event is the audit trail.
CREATE TABLE IF NOT EXISTS pos_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id TEXT,
  store_id       UUID REFERENCES stores(id) ON DELETE CASCADE,
  product_id     UUID REFERENCES products(id) ON DELETE SET NULL,
  upc            TEXT,
  event_type     TEXT NOT NULL CHECK (event_type IN (
                   'unmatched', 'insufficient_stock', 'duplicate'
                 )),
  detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_events_store_created
  ON pos_events (store_id, created_at);

-- ------------------------------------------------------------ cycle_counts
-- Blind cycle counts. variance_qty is derived, never typed in.
CREATE TABLE IF NOT EXISTS cycle_counts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id   UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  expected_qty INTEGER NOT NULL CHECK (expected_qty >= 0),
  counted_qty  INTEGER NOT NULL CHECK (counted_qty >= 0),
  variance_qty INTEGER GENERATED ALWAYS AS (counted_qty - expected_qty) STORED,
  counted_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cycle_counts_store_product
  ON cycle_counts (store_id, product_id, created_at);

-- ------------------------------------------------------ price_book_imports
-- Audit row for every Commander price-book pull/import.
CREATE TABLE IF NOT EXISTS price_book_imports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      UUID REFERENCES stores(id) ON DELETE SET NULL,
  source        TEXT NOT NULL DEFAULT 'commander-simulated',
  added_count   INTEGER NOT NULL DEFAULT 0 CHECK (added_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------ invoice_scans
-- An invoice OCR result is a DRAFT until a human confirms lines.
-- Nothing posts to the ledger from a scan alone (see invoice_lines).
CREATE TABLE IF NOT EXISTS invoice_scans (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id       UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  supplier       TEXT,
  invoice_number TEXT,
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'confirmed', 'void')),
  raw            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------ invoice_lines
-- One row per OCR'd invoice line. `confirmed` is set only by an explicit
-- human confirm call; only confirmed + matched lines ever become
-- 'receive' movements. Unmatched lines can never be confirmed.
CREATE TABLE IF NOT EXISTS invoice_lines (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_scan_id UUID NOT NULL REFERENCES invoice_scans(id) ON DELETE CASCADE,
  product_id      UUID REFERENCES products(id) ON DELETE SET NULL,
  name            TEXT NOT NULL,
  barcode         TEXT,
  qty             INTEGER NOT NULL CHECK (qty >= 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  status          TEXT NOT NULL DEFAULT 'unmatched'
                  CHECK (status IN ('matched', 'unmatched')),
  confirmed       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoice_lines_scan
  ON invoice_lines (invoice_scan_id);

-- =================================================================== VIEWS
-- The single source of truth for on-hand stock.
CREATE OR REPLACE VIEW store_product_on_hand AS
SELECT
  store_id,
  product_id,
  COALESCE(SUM(qty_delta), 0)::INTEGER AS on_hand,
  COUNT(*)::INTEGER AS movement_count,
  MAX(created_at) AS last_movement_at
FROM movements
GROUP BY store_id, product_id;

-- Convenience: every stocked product at every store, with on-hand (0 when
-- no movements exist yet) and par level for low-stock checks.
CREATE OR REPLACE VIEW store_inventory AS
SELECT
  ps.store_id,
  ps.product_id,
  p.barcode,
  p.name,
  p.category,
  p.cost_cents,
  ps.price_cents,
  ps.margin_pct,
  ps.par_qty,
  COALESCE(oh.on_hand, 0)::INTEGER AS on_hand
FROM product_stores ps
JOIN products p ON p.id = ps.product_id
LEFT JOIN store_product_on_hand oh
  ON oh.store_id = ps.store_id AND oh.product_id = ps.product_id;

-- ============================================================ v0.2.0: back office
-- Price book pushes, promotions, fuel, lottery, ordering, daily close,
-- billing. All tables are additive; nothing above changes behaviour.
-- The live Commander feed is still SIMULATED — pushes are recorded and
-- acknowledged by the simulated connector until Horizon certification
-- lands, at which point the real connector sends them over NAXML/CGI.

-- Reorder point per stocked product (drives low-stock alerts and order
-- suggestions). 0 = not set.
ALTER TABLE product_stores
  ADD COLUMN IF NOT EXISTS reorder_point INTEGER NOT NULL DEFAULT 0
  CHECK (reorder_point >= 0);

-- Discount recorded on a POS transaction when a promotion applied.
ALTER TABLE pos_transactions
  ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0
  CHECK (discount_cents >= 0);

-- ------------------------------------------------------------ promotions
-- One promotion = one deal on one product at one store.
-- type: 'multibuy' (buy buy_qty for pay_cents), 'bogo' (buy buy_qty,
-- get free_qty free), 'percent_off' (pct_off percent off the line).
CREATE TABLE IF NOT EXISTS promotions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('multibuy', 'bogo', 'percent_off')),
  buy_qty     INTEGER NOT NULL DEFAULT 1 CHECK (buy_qty > 0),
  free_qty    INTEGER NOT NULL DEFAULT 0 CHECK (free_qty >= 0),
  pay_cents   INTEGER CHECK (pay_cents IS NULL OR pay_cents >= 0),
  pct_off     NUMERIC(5,2) CHECK (pct_off IS NULL OR (pct_off > 0 AND pct_off <= 100)),
  starts_at   TIMESTAMPTZ,
  ends_at     TIMESTAMPTZ,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_promotions_store_product
  ON promotions (store_id, product_id, active);

-- -------------------------------------------------------- price_book_pushes
-- Audit row for every price push TO the register (the reverse of
-- price_book_imports, which pulls FROM it).
CREATE TABLE IF NOT EXISTS price_book_pushes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      UUID REFERENCES stores(id) ON DELETE SET NULL,
  source        TEXT NOT NULL DEFAULT 'commander-simulated',
  pushed_count  INTEGER NOT NULL DEFAULT 0 CHECK (pushed_count >= 0),
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------- fuel
CREATE TABLE IF NOT EXISTS fuel_tanks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  grade           TEXT NOT NULL,               -- e.g. 'Regular', 'Midgrade', 'Premium', 'Diesel'
  capacity_gallons NUMERIC(10,2) NOT NULL CHECK (capacity_gallons > 0),
  current_gallons NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (current_gallons >= 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, grade)
);

CREATE TABLE IF NOT EXISTS fuel_deliveries (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id       UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  tank_id        UUID NOT NULL REFERENCES fuel_tanks(id) ON DELETE CASCADE,
  bol_number     TEXT,                          -- bill of lading number
  supplier       TEXT,
  gallons        NUMERIC(10,2) NOT NULL CHECK (gallons > 0),
  cost_cents     INTEGER NOT NULL CHECK (cost_cents >= 0),
  delivered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fuel_readings (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tank_id      UUID NOT NULL REFERENCES fuel_tanks(id) ON DELETE CASCADE,
  gallons      NUMERIC(10,2) NOT NULL CHECK (gallons >= 0),
  source       TEXT NOT NULL DEFAULT 'gauge',  -- 'gauge' | 'delivery' | 'adjustment'
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- lottery
CREATE TABLE IF NOT EXISTS lottery_games (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  game_number       TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  ticket_price_cents INTEGER NOT NULL CHECK (ticket_price_cents > 0),
  tickets_per_pack  INTEGER NOT NULL CHECK (tickets_per_pack > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lottery_packs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  game_id      UUID NOT NULL REFERENCES lottery_games(id) ON DELETE CASCADE,
  pack_number  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'settled', 'returned')),
  tickets_sold INTEGER NOT NULL DEFAULT 0 CHECK (tickets_sold >= 0),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, game_id, pack_number)
);

-- --------------------------------------------------------------- ordering
CREATE TABLE IF NOT EXISTS suppliers (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  contact    TEXT,
  phone      TEXT,
  email      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft', 'sent', 'received', 'cancelled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ,
  received_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id           UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id      UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty             INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0)
);

-- ------------------------------------------------------------ daily_closes
-- The daily book: expected sales come from the day's POS transactions;
-- the owner counts the cash drawer and enters card + lottery totals.
-- over_short_cents is derived, never typed in.
CREATE TABLE IF NOT EXISTS daily_closes (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id             UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  close_date           DATE NOT NULL,
  expected_sales_cents INTEGER NOT NULL CHECK (expected_sales_cents >= 0),
  counted_cash_cents   INTEGER NOT NULL CHECK (counted_cash_cents >= 0),
  card_cents           INTEGER NOT NULL DEFAULT 0 CHECK (card_cents >= 0),
  lottery_cents        INTEGER NOT NULL DEFAULT 0 CHECK (lottery_cents >= 0),
  over_short_cents     INTEGER GENERATED ALWAYS AS
                         (counted_cash_cents + card_cents - expected_sales_cents) STORED,
  notes                TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, close_date)
);

-- ------------------------------------------------------------- billing
-- Subscription per store. No payment provider is wired in yet: a
-- subscription records the agreed plan + price; checkout (Stripe) is
-- the next step and must never be faked — until it lands, subscribing
-- records the plan and leaves payment collection to the owner.
CREATE TABLE IF NOT EXISTS subscriptions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  plan          TEXT NOT NULL CHECK (plan IN ('core', 'pro')),
  price_cents   INTEGER NOT NULL CHECK (price_cents > 0),
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'trialing', 'past_due', 'cancelled')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, plan)
);

-- ============================================================ v0.3.0: login + roles
-- Owner / employee accounts. The owner sees every store and manages
-- users, billing and store settings; an employee is tied to one store
-- and runs day-to-day operations there. Passwords are scrypt hashes
-- (see src/auth.ts) — never plaintext, never reversible. Sessions are
-- opaque random tokens; only their SHA-256 hash is stored, so a leaked
-- database row cannot be replayed as a login.
--
-- First run: when `users` is empty the app offers a one-time owner
-- setup screen. There is no default password anywhere.

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,          -- stored lowercase
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,                 -- scrypt$N$r$p$salt$hash
  role          TEXT NOT NULL CHECK (role IN ('owner', 'employee')),
  store_id      UUID REFERENCES stores(id) ON DELETE SET NULL,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  -- An employee always belongs to exactly one store; an owner is not
  -- tied to a store (NULL = every store).
  CHECK (role = 'owner' OR store_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_users_store ON users (store_id);

CREATE TABLE IF NOT EXISTS sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,             -- SHA-256 hex of the bearer token
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

-- ------------------------------------------- manager role + audit (v0.3.1)
-- Roles become owner / manager / employee. Managers and employees are
-- tied to one store; owners cover every store. The v0.3.0 CHECK
-- constraints are replaced by named ones. This block is idempotent:
-- it drops any role-related CHECK on users and re-adds the current
-- definitions, so it is safe on every boot, fresh or migrated.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'users'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', c.conname);
  END LOOP;
  ALTER TABLE users ADD CONSTRAINT users_role_check
    CHECK (role IN ('owner', 'manager', 'employee'));
  ALTER TABLE users ADD CONSTRAINT users_store_check
    CHECK (role = 'owner' OR store_id IS NOT NULL);
END $$;

-- Activity + security audit log: who signed in, who changed users,
-- who reset a password, who pushed prices. Append-only by convention;
-- user_email is copied so the trail survives account changes.
CREATE TABLE IF NOT EXISTS audit_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  user_email  TEXT,
  action      TEXT NOT NULL,
  detail      TEXT,
  store_id    UUID REFERENCES stores(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at
  ON audit_log (created_at DESC);

-- --------------------------------------------- CSV sales imports (v0.5.0)
-- Bridge until live Commander sync: the store exports a sales report,
-- uploads the CSV, reviews a preview, then confirms. Nothing posts
-- before confirm; the file hash makes re-importing the same file a
-- refusal, not a double deduction. Source stays 'csv-import' forever —
-- imported sales are never dressed up as live Commander data.
CREATE TABLE IF NOT EXISTS sales_imports (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  filename        TEXT NOT NULL,
  file_hash       TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('confirmed', 'void')),
  row_count       INTEGER NOT NULL DEFAULT 0,
  posted_count    INTEGER NOT NULL DEFAULT 0,
  blocked_count   INTEGER NOT NULL DEFAULT 0,
  total_units     INTEGER NOT NULL DEFAULT 0,
  total_cents     INTEGER NOT NULL DEFAULT 0,
  revenue_estimated BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, file_hash)
);
CREATE INDEX IF NOT EXISTS idx_sales_imports_store_created
  ON sales_imports (store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sales_import_lines (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id         UUID NOT NULL REFERENCES sales_imports(id) ON DELETE CASCADE,
  product_id        UUID REFERENCES products(id) ON DELETE SET NULL,
  barcode           TEXT,
  name              TEXT,
  qty               INTEGER NOT NULL,
  unit_price_cents  INTEGER,
  line_total_cents  INTEGER,
  status            TEXT NOT NULL
                    CHECK (status IN ('posted', 'unmatched', 'insufficient_stock', 'invalid')),
  detail            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_import_lines_import
  ON sales_import_lines (import_id);
ALTER TABLE sales_import_lines ADD COLUMN IF NOT EXISTS transaction_date DATE;
ALTER TABLE sales_import_lines ADD COLUMN IF NOT EXISTS transaction_id TEXT;

-- --------------------------------- password reset + invites (v0.6.0)
-- One-time links for password recovery and employee invitations.
-- Only the SHA-256 hash is stored; a link works once, then it is dead.
-- Invited users exist with active = FALSE and an unusable random
-- password until they accept and choose their own.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL CHECK (purpose IN ('reset', 'invite')),
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user
  ON auth_tokens (user_id, purpose);

-- --------------------------------------------- company tenancy (v0.8.0)
-- One deployment, many companies. Every store, product, user,
-- supplier and lottery game belongs to exactly one company; owners
-- see only their own company's stores and catalog. Existing data is
-- backfilled into the first company. Idempotent on every boot.
CREATE TABLE IF NOT EXISTS companies (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE stores ADD COLUMN IF NOT EXISTS pricing_method TEXT NOT NULL DEFAULT 'markup' CHECK (pricing_method IN ('markup', 'gross_margin'));
ALTER TABLE stores ADD COLUMN IF NOT EXISTS pricing_pct NUMERIC(6,2);
ALTER TABLE stores        ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE products      ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE users         ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE suppliers     ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE lottery_games ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE audit_log     ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE users         ADD COLUMN IF NOT EXISTS is_platform_admin BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
  default_company UUID;
BEGIN
  SELECT id INTO default_company FROM companies ORDER BY created_at LIMIT 1;
  IF default_company IS NULL THEN
    INSERT INTO companies (name) VALUES ('VSR Holdings')
    RETURNING id INTO default_company;
  END IF;
  UPDATE stores        SET company_id = default_company WHERE company_id IS NULL;
  UPDATE products      SET company_id = default_company WHERE company_id IS NULL;
  UPDATE users         SET company_id = default_company WHERE company_id IS NULL;
  UPDATE suppliers     SET company_id = default_company WHERE company_id IS NULL;
  UPDATE lottery_games SET company_id = default_company WHERE company_id IS NULL;
  UPDATE audit_log     SET company_id = default_company WHERE company_id IS NULL;
  -- The earliest owner administers the platform (creates companies).
  IF NOT EXISTS (SELECT 1 FROM users WHERE is_platform_admin) THEN
    UPDATE users SET is_platform_admin = TRUE
     WHERE id = (SELECT id FROM users WHERE role = 'owner'
                  ORDER BY created_at LIMIT 1);
  END IF;
END $$;

-- Store codes and barcodes are unique per company, not globally.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname, conrelid::regclass::text AS tbl
      FROM pg_constraint
     WHERE contype = 'u'
       AND conrelid IN ('stores'::regclass, 'products'::regclass)
       AND pg_get_constraintdef(oid) NOT LIKE '%company_id%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_stores_company_code
  ON stores (company_id, code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_company_barcode
  ON products (company_id, barcode);
CREATE INDEX IF NOT EXISTS idx_users_company ON users (company_id);
CREATE INDEX IF NOT EXISTS idx_stores_company ON stores (company_id);
-- Lottery game numbers are unique per company too.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE contype = 'u'
       AND conrelid = 'lottery_games'::regclass
       AND pg_get_constraintdef(oid) NOT LIKE '%company_id%'
  LOOP
    EXECUTE format('ALTER TABLE lottery_games DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_lottery_games_company_number
  ON lottery_games (company_id, game_number);

-- --------------------------------------------- website leads (v0.8.1)
-- Contact-form submissions from the public website. Stored, never
-- emailed from the page; the owner reads them in the app.
CREATE TABLE IF NOT EXISTS leads (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  store      TEXT,
  email      TEXT,
  phone      TEXT,
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at DESC);

ALTER TABLE pos_transactions ADD COLUMN IF NOT EXISTS request_hash TEXT;
-- Serialize ledger writers so concurrent checkouts/imports cannot oversell.
CREATE OR REPLACE FUNCTION guard_stock() RETURNS trigger AS $$
DECLARE stock BIGINT; product_company UUID; store_company UUID;
BEGIN
 SELECT company_id INTO product_company FROM products WHERE id=NEW.product_id FOR UPDATE;
 SELECT company_id INTO store_company FROM stores WHERE id=NEW.store_id;
 IF product_company IS DISTINCT FROM store_company THEN
  RAISE EXCEPTION 'Product does not belong to store company' USING ERRCODE='23514';
 END IF;
 IF NEW.cost_cents IS NULL THEN SELECT cost_cents INTO NEW.cost_cents FROM products WHERE id=NEW.product_id; END IF;
 SELECT COALESCE(SUM(qty_delta),0) INTO stock FROM movements WHERE product_id=NEW.product_id AND store_id=NEW.store_id;
 IF NEW.qty_delta<0 AND stock+NEW.qty_delta<0 THEN RAISE EXCEPTION 'Insufficient stock' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_stock_guard ON movements;
CREATE TRIGGER trg_stock_guard BEFORE INSERT ON movements FOR EACH ROW EXECUTE FUNCTION guard_stock();

-- Checkout state is separate from manually recorded agreements.
CREATE TABLE IF NOT EXISTS hosted_checkouts (
  store_id uuid REFERENCES stores(id) ON DELETE CASCADE,
  live boolean NOT NULL,
  session_id text NOT NULL UNIQUE,
  plan text NOT NULL CHECK (plan IN ('core','pro')),
  PRIMARY KEY (store_id, live)
);

-- Net-0 exception lines (7-Eleven) carry qty 0; allow them so one such
-- line cannot abort the whole draft. Idempotent on existing databases.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_lines_qty_check'
             AND pg_get_constraintdef(oid) NOT LIKE '%>= 0%') THEN
    ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_qty_check;
    ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_qty_check CHECK (qty >= 0);
  END IF;
END $$;

ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS discount_cents integer NOT NULL DEFAULT 0;
