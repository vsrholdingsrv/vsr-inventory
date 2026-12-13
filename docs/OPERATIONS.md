# VSR Inventory v0.6 operations

## Runtime and initial owner

Use Node 22.12+ and PostgreSQL 15+. Install from the repository root with
`npm ci`, then run `npm run build`, `npm run typecheck`, and `npm test`.
Existing inventory is preserved. Schema additions are applied by startup setup;
back up the production database before deploying any release.

The API is now authenticated by default. There is no anonymous demo bypass.
Existing v0.3–v0.5 accounts migrate once with their passwords, roles and store
assignments preserved. Existing sessions end; sign in again. The earlier public
setup endpoint is no longer mounted. For a fresh database, create the initial
owner on the API host using a trusted shell:

1. Set `DATABASE_URL`, `OWNER_EMAIL`, `OWNER_NAME`, and a unique
   `OWNER_PASSWORD` of at least 12 characters in that shell's environment.
2. Run `npm run create-owner --workspace=apps/api` from the repository root.
3. Remove `OWNER_PASSWORD` from the environment after the command succeeds.
4. Sign in, create employee accounts under Accounts, and assign their stores.

The bootstrap refuses to create an owner once one exists. Owners can create
additional owners, reset other users' passwords, disable accounts, and change
store assignments. Employees can change their own passwords. Changes to another
account revoke its existing sessions. The last active owner cannot be removed.
No email invitation or automated password-reset email is sent.

Passwords use salted scrypt. Opaque session tokens are stored only in HttpOnly
cookies; the database stores their SHA-256 digests. Sessions expire after 12
hours. Mutating authenticated requests require the session's CSRF token.
Sign-in attempts are limited per account and network address. A reverse proxy's
address is intentionally not trusted by default; configure a trusted proxy only
if the actual deployment topology is known.

## Frontend connection

Set `VITE_API_URL` to the API's HTTPS URL at frontend build time. Set
`WEB_ORIGINS` on the API to the exact frontend origin(s), comma separated,
without trailing slashes. Set `NODE_ENV=production` for Secure session cookies.
For frontend/API hosts on different sites, set `COOKIE_SAME_SITE=none` and use
HTTPS on both. Prefer same-site hosting or a same-origin proxy: browsers that
block third-party cookies can otherwise prevent cross-site login.

Local defaults use port 5173 for the frontend and port 4000 for the API.
The frontend's default API hostname follows the page hostname, so both
`localhost` and `127.0.0.1` work. Do not serve this development setup publicly.

## Roles and stores

Owners manage all stores and commercial settings. Managers work at assigned
stores and can manage operational workflows, prices, orders, imports and reports;
account administration, store settings and billing remain owner-only. The
purchase-order delivery review, export, cancellation and sending actions also
remain owner-only; managers may draft orders and receive sent orders. The
owner-only Audit screen records authentication changes and successful writes.
Employees see only assigned
stores and can receive stock, scan/look up products, count stock, review and
confirm invoice drafts, record losses, and view the inventory ledger.
Server authorization checks every protected API, including record ownership;
hiding a button is not the authorization boundary.

The header store selector scopes operational screens and resets their forms
when changing stores. Names, UPCs, categories and catalog costs are shared.
Shelf prices, locations, preferred vendors, reorder points, par levels, counts
and stock movements are store-specific. Inventory setup can stock an existing
catalog product at a new store without creating a duplicate UPC. Store settings
retain the existing cost-markup rollout operation; saving that markup reprices
the stocked products at that store, not a real POS register. Saving unrelated
store details does not reapply an unchanged markup.

## CSV merchandise sales

Required headers (any order):

```csv
transaction_id,line_id,barcode,quantity,unit_price,timestamp
SALE-001,1,049000050103,2,1.99,2026-12-12T12:00:00-05:00
```

Use stable transaction and line IDs from the source, string barcodes preserving
leading zeros, positive whole-unit quantities and final unit prices in dollars
with no more than two decimals. Prices exclude sales tax and include discounts.
Timestamps must include a timezone and must agree across one transaction's
lines. Map the source export to these columns before uploading. Returns, fuel,
lottery and fractional quantities are not supported by this merchandise import.
Limits: 2 MB and 5,000 rows. A template is available in the UI.

Preview never writes stock. Confirmation checks the entire batch again in a
transaction. Unknown products, conflicting duplicate IDs, inconsistent
transaction dates, or insufficient stock reject the batch without partial
posting. Exact duplicate lines are skipped, including overlapping exports.
Imported sales retain their sale timestamps and their unit-cost snapshot from
the catalog at import time; historical supplier costs cannot be reconstructed
from a CSV that does not provide them. Correct the catalog cost before importing.

Simulated POS checkout posts a complete basket atomically, applies store
promotions on the server, and uses a transaction ID to prevent duplicate retries.
Simulations change the selected store's inventory, so use a demo store when
experimenting. They are separated from imported sales in reports and daily close.

The existing Summary imports screen is retained for exports without transaction
IDs and supports column mapping. It refuses identical files, but cannot identify
overlapping reports. Never import overlapping periods or the same sales through
both importers. Summary rows without prices use current shelf prices and are
reported separately as potentially estimated revenue, dated when imported.
Historical v0.5 movements remain intact; those without revenue snapshots remain
in the legacy/manual report with incomplete-data warnings.

## Reports and physical counts

Reports filter by store, inclusive UTC dates and sales source. Gross profit is
merchandise revenue minus recorded cost; it is not net business profit. Losses
include shrinkage, damage, waste, expiry and negative count corrections. Positive
count corrections are not sales. Expenses, tax, fuel and lottery are excluded.
Exports include money in integer cents. Formula-like text cells are escaped.

Older sale rows without revenue/cost snapshots are flagged as incomplete.
Historical losses without a cost snapshot are explicitly marked as estimates
using the current catalog cost. New movement costs are snapshotted at posting.
Daily close uses imported merchandise sales for the selected UTC date; import
the complete day's sales first and enter cash/card totals on the same basis.

Counts derive expected stock on the server under a product lock; the client
cannot override it. Database triggers preserve the append-only movement ledger
and prevent negative inventory, including legacy write paths.

## Vendors and purchase orders

Vendors support contacts, email, phone, editing and archiving. Archived vendors
remain in history and cannot be selected for a new purchase order.

Orders can be drafted, reviewed, exported, emailed, cancelled before delivery,
and received once. Configure `SMTP_HOST`, `SMTP_PORT` (587 by default),
`SMTP_FROM`, and optionally `SMTP_USER` / `SMTP_PASSWORD`. Use
`SMTP_SECURE=true` for implicit TLS (normally port 465); otherwise STARTTLS is
required. No message is sent until an owner clicks the reviewed order's email
button. This release's automated tests use a fake mail adapter.

A successful send means the SMTP server accepted the message, not proof of inbox
delivery. An ambiguous failure goes to delivery review and cannot be blindly
resent. After checking the mail provider, an owner can record verified delivery
or verify that nothing was sent and allow retry. A crashed/in-progress send can
be reviewed after ten minutes. Without SMTP, export the order, deliver it
externally, and record how it was delivered. This does not pretend to send email.

## Invoice scans

OpenAI/Google Vision readers require the existing server-side provider keys;
without them the existing browser OCR/manual-entry paths remain available.
Every result stays a draft until reviewed. Unmatched lines can now be explicitly
matched to stocked products in the review table before confirmation. Configure
keys in the host's secret settings, never in frontend code or source control.

## Still pending

Live Commander sales synchronization, automatic live POS price changes, and
live fuel synchronization remain pending Verifone access/certification. The
connector and price pushes remain simulated. There is no configuration switch
that can turn the simulator into a real integration.

## Verification

`npm test` includes pure unit tests, router regressions and full authenticated
HTTP workflows backed by the embedded PostgreSQL engine PGlite. Migrations are
applied twice to verify reruns. Tests exercise store isolation, role permissions,
CSRF, session revocation, vendor/product setup, mail failure review, order
receipt, duplicate CSV imports, profit math, physical counts and stock protection.

For an isolated browser preview only, run `npx tsx apps/api/tests/preview.ts`
and the web development server. This preview uses an in-memory database, fake
mail delivery and explicit sample accounts (see that test helper); it is not a
production server or an authentication bypass in the application.
