# Deferred items (radiant-blood)

Items deliberately postponed so the core bank-syncing server stays small and clean.

## 1. Downstream client syncing (`seq` + `/source-feed`)
- **Status:** Deferred (design later).
- **What it covers:** A monotonic workspace sequence counter (`seq`) across `connection`, `source_account`, and `source_transaction` plus a cursor-based `GET /source-feed?since_seq=N` endpoint so downstream apps (Cost, local SQLite mirrors) can incrementally mirror changes without timestamp ties or missed rows.
- **Why deferred:** Keep the initial `radiant-blood` server focused on bank connections, Plaid syncing, and direct read queries; design the downstream client-sync protocol separately once the core is settled.

## 2. Additional bank providers (MX, SimpleFIN, Teller)
- **Status:** Deferred until provider #2 is needed.
- **What's prepared now:** Provider-neutral schema columns (`provider`, `external_*_id`), normalized `+inflow / -outflow` amounts, and typed `SyncTarget` / `ConnectStart` / `ConnectFinish` enums so adding MX or SimpleFIN later requires zero schema rewrites.

## 3. Native TCP `sql.mysql` driver for PlanetScale
- **Status:** Partially done — the PlanetScale MySQL HTTPS JSON adapter (`src/planetscale_mysql.blood`, `PlanetScaleMySql`) is implemented and live; only switching to a native TCP `sql.mysql` driver remains deferred.
- **What's deferred:** Switching from the HTTPS JSON adapter to a native TCP `sql.mysql` driver once upstream `anomalyco/blood#884`, `#1025`, and `#1232` merge and resolve `#12175`. All queries already go through Blood's `sql.Db` service with standard `?` placeholders (SQLite locally/tests; `PlanetScaleMySql` via `DATABASE_URL` in production).

## 4. Multi-user workspace invites
- **Status:** Deferred.
- **What's kept now:** Workspace membership exists with role-based access, but inviting a user into an existing workspace is not yet implemented. OAuth 2.1 (PKCE S256 + DCR + `rdm1.` tokens) and Device Flow are now implemented.

## 5. Multi-currency ledger & FX (Phase 2 & Phase 3)
- **Status:** Multi-currency fiat (Phase 0 + Phase 1) is **implemented** (`DECIMAL(28, 10)` major-unit amounts, `DECIMAL(28, 12)` FX rates, per-commodity balance invariant, `Conversions` system account, global `fx` table with global ECB via Frankfurter v2, cross-currency transfers, and `base_amount` / `as_of` spot valuation).
- **Still deferred — Phase 2 (Plaid Investments):** `commodity` catalog table, `source_holding`, and `/investments/*` sync.
- **Still deferred — Phase 3 (Tax lots & high-precision crypto):** tax-lot projection / FIFO cost basis and crypto 18-dp wei precision.

## 6. Bulk manual transaction import
- **Status:** Done — `POST /api/v1/workspaces/{ws}/accounts/{id}/transactions/import` (and MCP `transactions_import`) imports up to `500` posted manual transactions per request in one atomic DB transaction under one undoable `batch_id`, with Option 1 manual re-import on existing `(account_id, external_id)` (see [docs/architecture.md](architecture.md)).

## 7. Statement reconciliation
- **Status:** Deferred — statement reconciliation (e.g. balance assertions or per-posting `reconciled` on balance-sheet legs) is deferred; transactions currently track only `pending` (and `deleted_at`).

## 8. Auto-categorization & ledger automation
- **Status:**
  - Deterministic 3-tier auto-categorizer (no AI) is **Done** (`src/categorize.blood`, running after bank sync and batch manual import, plus on demand via `POST /api/v1/workspaces/{ws}/transactions/categorize` and MCP `transactions_categorize`; see [docs/architecture.md](architecture.md)).
  - Rules-only same-currency transfer matcher + cross-currency suggestions (and one-sided transfer hold) is **Done** (`src/transfer_match.blood`, running in the post-import pipeline before rules and auto-categorization, plus on demand via `POST /api/v1/workspaces/{ws}/transfers/match` and MCP `transfers_match`; cross-currency transfers are never auto-linked; see [docs/architecture.md](architecture.md)).
  - Structural rules engine is **Done** (`src/rules.blood`, `src/rules_patterns_store.blood`, `rule` table beside the ledger, running between `match_transfers` and `auto_categorize` with `wait_for_link`, `ask`, and `transfer` actions; CRUD via `GET/POST /api/v1/workspaces/{ws}/rules`, `PATCH/DELETE /api/v1/workspaces/{ws}/rules/{id}`, and MCP `rules_list`/`rule_create`/`rule_update`/`rule_delete`; see [docs/architecture.md](architecture.md)).
  - Recurring pattern scanner (`recurring_series` + `installment`, read-only `GET /patterns`) is **Done** (`src/recurring.blood`, `src/patterns.blood`, `src/rules_patterns_store.blood`, pure on-the-fly `radiant.pattern/1` derivation with nothing stored; exposed via `GET /api/v1/workspaces/{ws}/patterns`, `GET /api/v1/workspaces/{ws}/patterns/{id}`, and MCP `patterns_list`/`pattern_get`; see [docs/architecture.md](architecture.md)).
  - Refund month rule is **Done** (`src/refund.blood`, 120-day window, no `refund_of` column, running after `rules` and before Tiers 1–3; same calendar month copies the original's expense category or proportional splits via `allocate_decimal_by_weights`, staying `Uncategorized` if the original is uncategorized; different calendar month restricts to `income` categories only, hinting `INCOME_REFUND` for Tier 3; see [docs/architecture.md](architecture.md)).
  - Manual payee cleanup endpoint is **Done** (`src/payee_clean.blood`, on-demand only, never on import; Cost's full `clean_payee` / `chosen_payee`; `POST /api/v1/workspaces/{ws}/transactions/clean-payees` with `{ transaction_ids?, dry_run? }` in one undoable `user` batch, plus MCP `transactions_clean_payees`; see [docs/architecture.md](architecture.md)).
  - Inbox & proposals is **Done** (`src/inbox.blood`, `src/inbox_store.blood`, `proposal` table beside the ledger, 5 kinds, 5 statuses, deterministic `prop_<24 hex>` IDs, wired into transfers/loans/rules/categorizer, `wait_for_link` hidden, auto-withdrawal on user edits/links, REST `/inbox` & `/proposals`, MCP tools, and the `Inbox` web tab in `web/src/pages/inbox.tsx`; see [docs/architecture.md](architecture.md)).
  - Loans & escrow is **Done** (`src/loans.blood`, `src/loans_store.blood`, `loan` table beside the ledger, dated `EscrowStep`s, `decide_link_loan_payment` principal/escrow/interest splitting, link-one → link-all fixpoint, extra-principal suggestions, `loan_change` detection + undo stripping, auto `wait_for_link` `RuleOrigin.Loan` rule, exact-amount-pairs & hold fix, REST `/loans` & MCP tools; see [docs/architecture.md](architecture.md)).
- **Not planned:** AI categorization, same-account reversals.
- **Still deferred:** the 4 extra statistical pattern detectors (`cadence`, `changepoint`, `scan`, `episode`), and optional cached `pattern` table / `recurring` field on `GET /transactions`.
