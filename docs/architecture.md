# radiant-blood architecture

`radiant-blood` is a Blood 0.0.30, provider-neutral bank-sync server. It is a typed source
mirror of provider data (Plaid today) with OIDC sign-in against `account.anoma.ly`, slim
browser sessions, workspace API tokens, MCP OAuth 2.1 authorization, RFC 8628 Device Flow,
RBAC, encrypted provider credentials, an atomic lease-based sync engine, typed read queries,
a double-entry personal-finance ledger, a SolidJS web SPA served by Blood, and thin HTTP/MCP
surfaces. The database runs on PlanetScale MySQL/Vitess over HTTPS JSON in production
(`src/planetscale_mysql.blood`, `PlanetScaleMySql`, configured via `DATABASE_URL`, with
`SCHEMA_V2_MYSQL_SQL`) alongside local SQLite (`bsqlite`); all application code talks to it
through `sql.Db`, never to either adapter or `bsqlite` directly.

Deferred work (downstream incremental feeds, additional providers, native TCP `sql.mysql`
driver, multi-user workspace invites, Plaid Investments, and tax-lot/crypto projections)
lives in [docs/deferred.md](deferred.md).

## Database: 26 provider-neutral tables

All schema creation lives in `src/schema_v2.blood` (`init_schema_v2()`), which is idempotent
and creates exactly these 26 tables (281 fields, +2 MySQL virtual columns `posting.primary_flag` and `proposal.open_dedupe_key`) and 44 indexes
(9 ledger — 6 ledger/FX + `rule`, `proposal`, `loan` beside the ledger — 7 sync, 5 tenant, 5 OAuth).
Monetary amounts are stored in major units as MySQL `DECIMAL(28, 10)` (Blood `pkg/decimal`,
serialized as strict JSON decimal strings on REST/MCP, e.g. `"-50.00"`); FX rates
are `DECIMAL(28, 12)`; currency/commodity codes are `VARCHAR(64)`.

### Identity and access (5)

- `user` — external identity keyed by `(issuer, sub)`, with profile and disabled state.
- `session` — browser sessions keyed by hashed bearer token, with expiry and revocation.
- `api_token` — workspace-scoped hashed `rdt1_*` bearer tokens with role, expiry, and revocation.
  Verification is strictly read-only.
- `workspace` — tenant boundary with unique slug, display name, base currency, categorization
  settings (`categorize_mode`, `default_expense_category_id`, `default_income_category_id`), and
  soft delete.
- `workspace_member` — `(workspace_id, user_id)` membership and `WorkspaceRole`.

### OAuth and device flow (5)

- `oauth_client` — dynamically registered MCP OAuth clients with name and redirect URIs.
- `oauth_flow` — short-lived upstream OIDC login and authorization flows keyed by state, with
  PKCE verifier, nonce, browser-binding hash, return path, approval, and expiry.
- `oauth_code` — one-time hashed authorization codes bound to client, user, redirect URI,
  PKCE S256 challenge, scope, and expiry.
- `oauth_grant` — rotating hashed `rdm1.` access/refresh tokens per client, user, and scope,
  with expiry, revocation, and `previous_refresh_hash` for refresh-replay detection.
- `device_code` — RFC 8628 device authorizations keyed by hashed device code and unique user
  code, with `pending | approved | denied | consumed` status, poll interval, and expiry.

### Connect and credentials (2)

- `connect_token` — one-time provider connect handoff tokens (`new` or `update` mode).
- `provider_credential` — encrypted provider secrets keyed by
  `(workspace_id, connection_id)`, with `key_version` and `revoked_at`. Never
  exposed through query or MCP surfaces.

### Source mirror and sync (5)

Only entities customized by the user carry the `source_` prefix: `source_account` and
`source_transaction`.

- `connection` — one row per connection/provider item: `external_id`, institution,
  status JSON, sync cursor, dirty flag, lease timestamp, cursor/error state, and
  `consent_expires_at`. `uq_connection_ext` is globally unique on `(provider, external_id)`
  so two workspaces cannot claim the same provider connection.
- `source_account` — pure bank-sync account records keyed by `(workspace_id, provider,
  external_id)`, with `NOT NULL` `connection_id`, `institution_id`, and `institution_name`
  (no `provider = 'manual'`, no `batch_id`), plus `persistent_account_id`, `holder_category`,
  `apy`, and balances.
  `current_balance` is a signed `DECIMAL(28, 10)` major-unit amount: negative for liabilities
  (`credit`/`loan`) and positive for asset accounts; `available_balance` and `credit_limit`
  are positive `DECIMAL(28, 10)` magnitudes; `currency` is `VARCHAR(64)`. Deduplication checks
  `external_id`, then `persistent_account_id`, then `(institution_id, mask, type, currency)`
  (`idx_source_account_dedup`).
- `balance_snapshot` — change-only time-series balance captures per `source_account_id`
  (matching `account.source_account_id`), with `currency` (`VARCHAR(64)`) and `DECIMAL(28, 10)`
  balances.
- `source_transaction` — pure bank-sync transactions (`connection_id` is `NOT NULL`; no
  `provider = 'manual'`, no `batch_id`) keyed uniquely by
  `uq_source_tx_ext (workspace_id, provider, external_id)` and linked to `source_account` via
  `source_account_id`. `amount` (`DECIMAL(28, 10)`) is normalized `+inflow / -outflow` in
  `currency` (`VARCHAR(64)`), with typed status JSON (pending/posted/superseded/removed),
  `merchant_name`, `merchant_name_raw` (no legacy `name` column; prefers provider
  `original_description` and falls back to provider `name`), `category_primary`,
  `category_detailed`, `merchant_id`,
  `merchant_category_code`, `transaction_code`, `check_number`, `merchant_logo_url`,
  `merchant_website`, and nullable typed `meta_json` (`payment_channel`, `counterparties`,
  `location`, and `payment_meta` with `reference_number`, `payment_method`,
  `payment_processor`).
- `sync_run` — audit record for each connection sync: trigger, status, counts (`added_count`,
  `modified_count`, `removed_count`, and `skipped_deleted_count` — incoming synced transactions
  on active accounts that matched a locally-deleted transaction, not counted in `added`/`modified`),
  cursor range, error, and timestamps.

### Double-entry ledger (9)

Six ledger/FX tables plus `rule` (projected from `change`), and `proposal` and `loan` stored beside the ledger. Transactions, accounts, and rules follow
a unified `change` log + `reduce(source?, changes)`:
- **Synced entities** have `source = Some(row)` and `0..N` edit ops in `change` (never
  `Create`); untouched synced rows have **0** rows in `change`.
- **User-created entities** (manual transactions, manual `asset`/`liability` accounts,
  categories, and rules) have `source = None` and `changes[0] = Create*` (rules may also be deleted and re-created with the same deterministic `rule_loan_<hash>` ID). The 6 system accounts are seeded
  directly. (`proposal` and `loan` live beside the ledger in their own tables, outside `change`.)

**Bank syncs are NOT undoable** and never write to `batch` or `change` (sync history lives in
`sync_run`; post-sync auto opening balances, transfer matching, loan matching, and auto-categorization each write a separate undoable `pipeline` batch). User,
agent, and pipeline mutations write to `batch` and `change`. Undo/redo toggles
`change.active` (`0` on undo, `1` on redo) on the root `user` or `pipeline` batch and re-projects — **zero**
inverse `change` rows and **zero** side-effect `change` rows; every undo/redo still inserts a
`batch` row (`source = 'undo'`, `reverts_batch_id`) for the Activity log. Every batch can be
undone at most once (`409` on double-undo); redo is undoing the undo batch. An inactive `Create`
(manual transaction, manual account, or category) is treated as fully deleted (removed from
projection tables; skipped by `rebuild_workspace_ledger`). Undoing a pending payee/date edit (or
synced account rename) resumes tracking `source_*` automatically.

**Per-field-group + cross-entity conflict checks:** `TxSlots` (5 slots: `date`, `payee`, `notes`,
`deleted_at`, `postings`; `deleted_at` conflicts with `postings`, `Create` with all, `Log` with none), `AccountSlots` (6 slots: `name`,
`parent_id`, `subtype`, `description`, `closed`, `deleted_at`; `Create` and `deleted_at` conflict with
all), and `RuleSlots` (6 slots: `name`, `matcher`, `action`, `priority`, `enabled`, `deleted`; `Create` and `Delete` conflict with all). Any overlapping later active edit or cross-entity conflict (referenced account/category,
active child account, deleted parent/cycle, deleted category or orphaned transfer on restore,
active transfer counterpart on remove, duplicate `external_id`) returns `409 Conflict`
and sets `undoable: false` + `undo_blocked_reason` on `GET /activity`.

- `batch` — header table with 1 row per user/agent mutation, pipeline run, or undo/redo action:
  `workspace_id`, `id` (all batch IDs use the unified `bat_` prefix), `seq`, `source` (`user | undo | pipeline`), `summary`, `reverts_batch_id`,
  `undone_by_batch_id`, `entity_count`, `op_count`, and `created_at`. Indexed by
  `idx_batch_seq (workspace_id, seq)` and unique `uq_batch_reverts (workspace_id,
  reverts_batch_id)`.
- `change` — unified event log enforced by SQLite triggers, recording `(entity_type, entity_id)`
  (indexed on `(workspace_id, entity_type, entity_id, id)`), `batch_id`, `batch_source`,
  `op_json`, and `active` (`1` = active, `0` = undone; all other columns remain immutable, rows
  are never deleted). Covers `transaction` (projects to `"transaction"` and `posting`),
  `account` (projects to `account`), and `rule` (projects to `rule` via `RuleOp` `Create`/`Update`/`Delete`). `BatchSource` has 3 variants: `user`, `undo`, and `pipeline`
  (no schema change; no `import`, no `system`; `pipeline` batches are undoable in Activity).
  `TransactionOp` has **6** variants: `Create`, `Update` (with
  `deleted_at: Patch<str>` for delete/restore), `AddPosting`,
  `UpdatePosting`, `RemovePosting`, and `Log`. `AccountOp` has **2** variants: `Create` (for
  manual `asset`/`liability` accounts and categories) and `Update` (with
  `deleted_at: Patch<str>` for delete/restore; same pattern for future CRUD entities like
  `RuleOp`). Nullable fields use `Patch<T> = Keep | Clear | Set(T)` (unchanged fields are
  omitted in JSON; `Clear` is encoded as `null`). There are no bank-update or source-account-relink ops.
- `account` — rebuildable unified chart of accounts projected via `reduce(source?, changes)`,
  with kind `asset | liability | income | expense | equity`, nullable `subtype` (normalized lowercase `snake_case` `VARCHAR(64)`, projected from `source_account.subtype` for synced accounts, optional and undoable on `POST`/`PATCH /accounts` and MCP `account_create`/`account_update`, `NULL` for categories and system accounts), nullable `commodity`
  (`VARCHAR(64)`; `NULL` for multi-commodity accounts: categories, system accounts, and
  brokerages), optional `source_account_id`
  (present for synced bank accounts, `NULL` for manual, category, and system accounts; strict
  1-to-1 with `source_account` via plain `uq_account_source (workspace_id, source_account_id)`,
  no MySQL virtual column, no `acc_<stem>_2` suffixing, and no restore-unlinked logic),
  optional `system_kind`, `closed`, and `deleted_at`. Categories also keep `closed`.
- `"transaction"` — rebuildable header projection with `id`, nullable `source_transaction_id`
  (`NULL` for manual transactions), `account_id` (`NOT NULL`, always projected to the
  transaction's primary ledger `account.id` — for synced, manual, opening-balance, and deleted
  transactions), nullable `external_id` (projected from `TransactionOp.Create` for manual
  transactions, which carries no separate external account field and reads the primary posting's
  `account_id`; unique via `uq_transaction_manual_ext` as
  `UNIQUE (workspace_id, account_id, external_id)`, with no MySQL virtual column), `date`,
  `payee`, `notes`, `pending`, and nullable `deleted_at` (`VARCHAR(64)`, matching
  `account.deleted_at`; set to `now` on user delete or `TxStatus.Removed.at` on bank removal;
  `transaction` only tracks `pending` and `deleted_at`, with no `reconciled`/`cleared`/`uncleared`
  status); there is no `refund_of` column and no `source_txn` table.
- `posting` — rebuildable balanced postings with `id`, `transaction_id`, `account_id`
  (pointing to ledger `account.id`), `amount` (`DECIMAL(28, 10)`), required `commodity`
  (`VARCHAR(64)`), nullable `base_amount` (`DECIMAL(28, 10)`, store-projected in
  `workspace.currency`), `date`, `pending`, `primary`
  (boolean `0 | 1`, partial unique index `WHERE "primary" = 1`; MySQL uses virtual column `primary_flag`), and optional `transfer_id`,
  plus `idx_posting_acc_comm (workspace_id, account_id, commodity, pending)`. There is no
  `line_no` and no per-posting `status` column; `id` and `account_id` are never `NULL`; and every transaction
  satisfies the per-commodity balance invariant `∀c: SUM(amount) == 0`.
- `fx` — global FX rates (ECB rates fetched via Frankfurter v2; 5 columns, no `workspace_id`,
  no `source`): `from_commodity`, `to_commodity`, `date`, `rate` (`DECIMAL(28, 12)`), and
  `updated_at`, with primary key `(from_commodity, to_commodity, date)` and index
  `idx_fx_lookup (to_commodity, from_commodity, date)`.
- `rule` — workspace-scoped structural post-import rules projected from `change` (`entity_type = 'rule'`, 10 columns;
  undoable/redoable in Activity, recreated by `rebuild_workspace_ledger`, cleared on `dev/reset`):
  `workspace_id`, `id`, `name`, `matcher_json`, `action_json`, `priority`, `enabled`,
  `origin_json`, `created_at`, and `updated_at`, with primary key `(workspace_id, id)` and index
  `idx_rule_ws_priority (workspace_id, enabled, priority DESC, id)`.
- `proposal` — workspace-scoped review proposals stored beside the ledger (13 columns, plus MySQL
  virtual column `open_dedupe_key`; not in `change`, untouched by `rebuild_workspace_ledger`,
  cleared on `dev/reset`): `workspace_id`, `id` (deterministic `prop_<24 hex>`), `kind`
  (`transfer | category | split | loan | loan_change`), `status`
  (`open | applied | accepted | rejected | withdrawn`), `reason` (default `''`), `dedupe_key`
  (nullable; MySQL adds virtual `open_dedupe_key = CASE WHEN status = 'open' THEN dedupe_key ELSE NULL END`),
  `tx_ids_json`, `payload_json`, `evidence_json`, `score`, `batch_id` (nullable), `created_at`, and
  `updated_at`, with primary key `(workspace_id, id)`, index
  `idx_proposal_ws_status (workspace_id, status, kind, id)`, and unique index
  `uq_proposal_open_dedupe` (SQLite partial unique index on `(workspace_id, dedupe_key) WHERE status = 'open' AND dedupe_key IS NOT NULL`;
  MySQL `UNIQUE KEY (workspace_id, open_dedupe_key)`).
- `loan` — workspace-scoped tracked loan metadata and escrow schedules stored beside the ledger
  (8 columns; not in `change`, untouched by `rebuild_workspace_ledger`, cleared on `dev/reset`):
  `workspace_id`, `account_id`, `interest_category_id`, `escrow_category_id` (nullable),
  `escrow_json` (dated `EscrowStep`s), `changes_json` (recorded `LoanChange` explanations),
  `created_at`, and `updated_at`, with primary key `(workspace_id, account_id)`.

`rebuild_workspace_ledger` rebuilds `account`, `"transaction"`, and `posting` (plus the 6
system accounts) in 2 passes: all `source_*` winners first, then `change` entity IDs not in
`seen` (applying only `active = 1` rows and skipping entities whose `Create` is inactive).

Each workspace has six system accounts (`SystemAccountKind`), seeded directly with 0 `change`
rows unless renamed or edited: `Uncategorized`, `Transfers in transit`, `Opening balances`,
`Reconciliation differences`, `Conversions` (`conversions`, `equity`, multi-commodity), and
`Payment` (`payment`, `equity`, `sys_payment_<ws>`, for payments to untracked accounts and expired
transfer holds).
Every new workspace (and `POST /api/v1/workspaces/{ws}/dev/reset`) is also seeded with the 46
default categories documented in [docs/categories.md](categories.md) (4 flat `income` + 11
`expense` groups + 31 `expense` children). They are normal, editable `account` rows with
`commodity = NULL`, seeded via `AccountOp.Create` in `change` with no `batch` row.

ID prefixes and order-independent pending → posted: source rows use 24-hex deterministic hashes
with distinct prefixes (`sacc_`, `stx_`, `snp_`); bridged ledger rows use clean `acc_`, `tx_`,
and `p_<stem>_1`/`p_<stem>_2` prefixes (no double-prefixing); all batch IDs use the unified `bat_` prefix. `transaction.id` is derived from
`replaces_pending_ext_id ?? external_id` (`tx_<24-hex>`), with initial postings `p_<stem>_1`
and `p_<stem>_2`. `Posted` always beats `Pending` (including a late `Pending` arriving in a
later sync, marked `Superseded`); `Removed` only sets `deleted_at` (`TxStatus.Removed.at`) when no active `Posted`/`Pending` row
remains; split amount deltas route to `Uncategorized`.

Manual re-import (Option 1 — `reduce_transaction_with_sys` / `decide_reimport_manual`):
- For manual transactions (`source = None`), `reduce` uses the **latest active
  `TransactionOp.Create`** as the base (the first active op must still be a `Create`), replays
  all active non-`Create` ops on top in `id` order, and when there are `2+` active `Create`s
  runs the same auto-balance step as `source_transaction` (routing amount deltas on
  splits/transfers to `Uncategorized`).
- Re-importing an existing `(account_id, external_id)` via `POST /transactions` or
  `POST /accounts/{id}/transactions/import`: if already deleted (`deleted_at IS NOT NULL`),
  quiet no-op; if unchanged vs the latest active `Create`, quiet no-op (0 `change` rows); if
  changed (same commodity; `409` on commodity mismatch), appends a new `TransactionOp.Create`
  reusing the original `p1`/`p2` posting IDs so user edits (`payee`, `notes`, `date`, category,
  splits, transfers) stay intact and the re-import batch itself is undoable.

Auto opening balance on initial sync (`ledger_ensure_opening_balances`):
- Runs in `run_sync_with_emb` for newly created single-commodity `source_account`s; skips
  multi-commodity `investment` accounts.
- Dated 1 day before the earliest settled transaction, or `today` when none exist, with
  `delta = bank_balance - settled_book` and `external_id = NULL`.
- Idempotent and written as one undoable `pipeline` batch.

Webhook drainer (`drain_dirty_connections_with_emb` /
`drain_dirty_connections_background_with_emb`):
- Drains dirty connections using `run_sync_with_emb` plus best-effort `sync_refresh_fx_and_rematch` (skipped on `0`-touched no-op syncs; re-runs `ledger_match_transfers` whenever FX refresh re-projects `> 0` rows so cross-currency transfer proposals appear on the first sync). `commit_sync` runs incremental `lg_sync_source_incremental_in_tx` atomically inside the same `sql.tx_write` as `source_*`, `sync_cursor_json`, and `sync_run` (re-reducing only touched accounts/transactions and their pending/posted/superseded siblings; `0/0/0` syncs skip transaction projection).
- Configured via `WEBHOOK_DRAIN_INTERVAL_SECS` (default `15`; `0` disables the background drainer).

Post-import pipeline order:
`import / sync → opening_balances → match_transfers → match_loans → rules → refunds → auto_categorize (Tiers 1–3)`
(runs in `run_sync_with_emb` and `ledger_import_manual_transactions`). Transfer matching is also
available on demand via `POST /api/v1/workspaces/{ws}/transfers/match` (optional `{ dry_run?: bool }`)
and MCP `transfers_match`.

Transfer matching (`src/transfer_match.blood`, pure, rules-only, zero-AI, ported from Cost's
`cost-match`):
- **Candidates & pair-level guard:** live, settled, unlinked 2-posting rows on tracked
  `asset`/`liability` accounts (including `Uncategorized`, unlinked `Transfers in transit`,
  `pipeline_categorized`, and `user_owned` rows), evaluated with a pair-level `match_transfers`
  guard (using provider-neutral `provider_transfer`, `in_transit`, `pipeline_categorized`,
  `user_owned`, and `rule_target_account_id` flags). Pairs touching a `user_owned` leg are emitted
  as proposals in `balanced`/`hands_on` and auto-linked in `hands_off`.
- **Order:**
  1. **Vetoes:** pending rows; previously linked & undone/unlinked pair from `change`; refunds/fee
     waivers (ignoring account name after `transfer from|to`); card inflow without payment phrase
     or provider transfer flag; two liabilities without balance-transfer text.
  2. **Same-currency card payments:** `card_date ∈ [bank − 3 cal days, bank + 1 biz day]`.
  3. **Same-currency generic:** `≤ 1` biz day strict, `≤ 3` biz days with `mask` /
     `institution_name` / dual `provider_transfer` clue; 1-to-1 best assignment per cluster, no
     subset-sum.
  4. **Cross-currency suggestions:** `≤ 5` biz days, `base_amount` within 5%, transfer signal.
- **Hard rule:** cross-currency transfers are **never** auto-linked — not even in `hands_off` mode
  (always left unlinked and returned only in `suggestions` for the inbox; manual
  `POST /transfers/link` still links them).
- **Modes & writes:** `balanced` and `hands_on` auto-link strict 1-edge clusters (proposing pairs
  with a `user_owned` leg); `hands_off` also auto-links same-currency 2–3 biz day clue-backed,
  best-assignment, and `user_owned` pairs. Writes one undoable `pipeline` batch
  (`"Linked N transfer(s)"`) with `TransactionOp.Log` on each leg.
- **Transfer hold & 3-day expiry:** detected one-sided transfers (provider-neutral
  `ProviderCategoryKind` transfer-like hints or `tm_looks_like_transfer_hold`, with `shared_issuer`
  and counter-mask veto) are held in `Transfers in transit` for up to 3 days
  (`TRANSFER_HOLD_MAX_DAYS = 3`); once expired without a match, they route to the `Payment` system
  account (with `LoanPayment` trying Tier 3 first, else `Payment`; `AccountTransfer` and
  `OtherTransfer` never run Tier 3).

Loans & escrow (`src/loans.blood` + `src/loans_store.blood`, stored beside the ledger in `loan`,
untouched by `rebuild_workspace_ledger`, cleared on `dev/reset`):
- **Model & escrow schedule:** each tracked liability account stores `interest_category_id`,
  optional `escrow_category_id`, dated `EscrowStep`s (`{ from, amount, batch_id? }`, resolved via
  `loan_escrow_on` and updated via `loan_set_escrow_step`), and recorded `LoanChange` explanations
  (`escrow_changed | rate_changed | recast | one_time | other`, with optional `batch_id`).
- **Linking (`decide_link_loan_payment`):** links a settled loan-account credit (principal) to a
  settled outflow payment on another account, splitting the payment into principal (routed through
  `Transfers in transit` with a shared `transfer_id`), optional escrow (from the active
  `EscrowStep` on the payment date), and the interest remainder.
- **Matching (`plan_loans` / `match_loans`):** runs after `match_transfers` and before `rules`.
  Uses a link-one → link-all fixpoint so linking one payment establishes the recurring pattern and
  links matching remaining payments in the same run; also emits extra-principal suggestions
  (`LinkLoanPayment { extra_principal: true }`) and handles exact-amount-pairs and the one-sided
  transfer hold fix so loan payments are not swallowed or mis-held before loan matching.
- **Payment-change detection & undo stripping:** when a tracked loan's payment total shifts, emits
  a `loan_change` (`ExplainLoanChange`) proposal covering the affected credits (with optional
  `suggested_reason` and `suggested_escrow`); accepting records the `LoanChange` (and new
  `EscrowStep` when `escrow_changed`) tagged with `batch_id`, and undoing that batch strips the
  matching `EscrowStep` / `LoanChange` entries.
- **Auto `wait_for_link` rule:** tracking a loan automatically maintains a `wait_for_link` rule
  with `RuleOrigin.Loan { account_id }` (deterministic ID via `loan_rule_id`), matching on the
  normalized payee with no `RuleAmount.Exact` constraint, so incoming loan payments wait to be
  linked instead of being auto-categorized.

Inbox & proposals (`src/inbox.blood` + `src/inbox_store.blood`, stored beside the ledger in
`proposal`, untouched by `rebuild_workspace_ledger`, cleared on `dev/reset`):
- **5 kinds (`ProposalKind`):** `transfer` (`LinkTransfer`), `category` (`SetCategory`), `split`
  (`SplitNeeded`), `loan` (`LinkLoanPayment`), and `loan_change` (`ExplainLoanChange`).
- **5 statuses (`ProposalStatus`):** `open`, `applied`, `accepted`, `rejected`, and `withdrawn`.
- **Deterministic IDs:** `derive_proposal_id` hashes `"{kind}|{canonical_key}"` with SHA-256 to
  produce `prop_<24 hex>` (canonical sorted pair for transfers, preventing duplicate proposals
  across re-runs).
- **Wiring:** populated by transfer matching (including cross-currency and ambiguous transfer
  suggestions), loan matching (`loan` and `loan_change`), structural rules (`ask` prompts and
  `wait_for_link`), and the auto-categorizer (below-threshold `SetCategory` and `SplitNeeded`).
- **Proposal-based inbox & schema deduping:** `GET /api/v1/workspaces/{ws}/inbox` (and MCP
  `inbox_list`) returns a list of `open` `proposal` rows (`InboxResult { items, total, transaction_count }`,
  sorted by `date_max DESC, proposal.id ASC`), one `InboxItem` per open proposal with its
  `transactions` summaries (`count`, `date_min`, `date_max`, representative transaction fields, and
  optional `latest_log`). Open proposals are deduped on insert via `proposal.dedupe_key` and
  `uq_proposal_open_dedupe`, grouping matching `category` transactions into a single proposal's
  `tx_ids_json`. Rows matched by `wait_for_link` are hidden from the inbox for up to 14 days
  (`WAIT_FOR_LINK_MAX_DAYS`); once `today - tx.date > 14` days they surface with reason
  `"wait_for_link_expired"` (unlinked loan credits are never hidden, and secondary credits covered
  by an open `ExplainLoanChange` proposal are folded under the primary credit).
- **Single-tx shrink, batch accept & reject:** resolving a single transaction (e.g.
  `PATCH /transactions/{tx_id}` with `{ category_id }`) removes only that `tx_id` from a grouped
  proposal's `tx_ids_json`, withdrawing the proposal only when `tx_ids` reaches `0`; open proposals
  touching an edited, split, deleted, or linked transaction are otherwise shrunk or withdrawn
  automatically. Accepting a `category` proposal (`POST /proposals/{id}/accept`, optional/required
  `{ category_id }`, including `sys_payment_<ws>`) categorizes all live `tx_ids` in one undoable
  `bat_` batch. Rejecting a `LinkTransfer` proposal marks it `rejected`, releases unlinked
  `in_transit` legs to `Uncategorized`, and opens/merges their `category` proposals when not
  `hands_off`.
- **Web UI:** exposed in the `Inbox` tab (`web/src/pages/inbox.tsx`) as one row per open proposal,
  with expandable grouped `category` rows (per-row and whole-group categorization), single-row
  `LinkTransfer` rows (stacked amounts for cross-currency), reason badges, proposal evidence, and
  Accept/Reject actions (with inline category or loan-change reason `<select>` when required).

Rules (`src/rules.blood` + `src/rules_patterns_store.blood`, ported from Cost's `docs/rules.md`,
projected from `change` with `entity_type = 'rule'` via `RuleOp` `Create`/`Update`/`Delete`,
`RuleSlots` = 6, undoable/redoable, recreated by `rebuild_workspace_ledger`, cleared on
`dev/reset`):
- **Evaluation:** enabled rules only, ordered by `priority DESC, id ASC`, first match wins,
  applied to undecided rows only (between `match_loans` and `refunds` / `auto_categorize`).
- **Matchers** (at least one required): `payee`, `account_id`, `direction`, `commodity`, `amount`
  (`Exact` or inclusive `Range` on `|amount|`), and `text_contains`.
- **Exact 3 structural actions** (no `set_category`, `rename`, or `split`):
  - `wait_for_link` and `ask` — leave the transaction `Uncategorized` even in `hands_off` mode
    (counted in `skipped_rule_count`) and append a deduped `TransactionOp.Log` (skipped when it
    matches the transaction's latest active `Log` message; written under `bat_rlog_*` with no
    `batch` row when only rule logs are emitted so Activity stays uncluttered). In `hands_off`
    mode only, settled `wait_for_link` rows older than 14 days (`WAIT_FOR_LINK_MAX_DAYS`) expire
    via the same Tier 3 / default fallback rethink as `Transfers in transit` (skipping Tiers 1 & 2,
    logging `"Wait for link expired (14d) — ..."`, and swept on sync via
    `ledger_find_expired_wait_for_link_ids`); `balanced` and `hands_on` keep them `Uncategorized`
    and surface them in Inbox as `wait_for_link_expired`.
  - `transfer { account_id }` — holds the counter-posting on `Transfers in transit` with
    `TransactionOp.Log` in the undoable `pipeline` batch (counted in `held_transfer_count`).

Patterns (`src/recurring.blood` + `src/patterns.blood` + `src/rules_patterns_store.blood`, ported
from Cost's `recurring.rs` + `patterns.rs`, pure read-only on-the-fly derivation, nothing stored,
schema `radiant.pattern/1`):
- **`RecurringDetector` (`"recurring"`):** emits `recurring_series` and `installment` (`N/T` and
  BNPL markers) across 6 cadences (`weekly`, `biweekly`, `semimonthly`, `monthly`, `quarterly`,
  `yearly`), with `fixed`/`variable` exact `Decimal` amounts and `active`/`ended` status.
- **Grouping & IDs:** multi-currency grouped per `(group_key, account_id, commodity, direction)`,
  deterministic `pat_<24 hex>` IDs, and per-commodity `recurring_totals`.
- **Reserved kinds:** all 18 `PatternKind` names are reserved in the enum for future detectors.

Refund month rule (`src/refund.blood`, pure, 120-day window, no `refund_of` column):
- Runs after `rules` and before auto-categorization Tiers 1–3.
- **Same calendar month:** copies the original transaction's expense category (or proportional
  splits via `allocate_decimal_by_weights`); stays `Uncategorized` if the original is
  uncategorized.
- **Different calendar month:** restricts categorization to `income` categories only (hinting
  `INCOME_REFUND` for Tier 3).

Manual payee cleanup (`src/payee_clean.blood`, on-demand only, never on import):
- Ports Cost's full `clean_payee` / `chosen_payee` display-name cleanup, plus
  `clean_payee_with(raw, true)` when `merchant_name` is `null` (strips noise on mixed-case strings
  while preserving kept-word casing and masked/cued account last-4 digits).
- Exposed via `POST /api/v1/workspaces/{ws}/transactions/clean-payees`
  (`{ transaction_ids?, dry_run? }`, writing one undoable `user` batch) and MCP
  `transactions_clean_payees`.

Auto-categorization (`src/categorize.blood`, deterministic, local-only):
- **Triggers:** runs automatically after bank sync (`run_sync`, scoped to that sync's touched
  transactions) and after batch manual import (`POST /accounts/{id}/transactions/import` and MCP
  `transactions_import`, scoped to newly added transactions), plus on demand via
  `POST /api/v1/workspaces/{ws}/transactions/categorize` (optional
  `{ dry_run?: bool, mode?: "hands_off" | "balanced" | "hands_on" }`, replacing `guess`)
  and MCP `transactions_categorize`.
- **No LLM / payee projection on import:** on import, `merchant_name` is used as-is when present;
  when `merchant_name` is `null`/empty, the projected base `payee` is cleaned via
  `clean_payee_with(merchant_name_raw, true)` while `source_transaction.merchant_name_raw` stays
  untouched. Auto-categorization never mutates `transaction.payee` (further payee cleanup is
  on-demand via `POST /transactions/clean-payees` / MCP `transactions_clean_payees`);
  `descriptor_key` is matching-only. Static embeddings run locally in pure Blood with no network
  calls.
- **Provider-category isolation:** `provider_category_hint` in `src/provider_plaid.blood` (strictly
  gated on `provider == "plaid"`) translates raw Plaid PFCv2 codes into provider-neutral
  `ProviderCategoryKind` (`Normal | AccountTransfer | OtherTransfer | LoanPayment | BankFee`) plus
  an optional `category_description` (via `src/pfc_taxonomy.blood`). Zero Plaid PFCv2 strings live
  in `src/categorize.blood`, `src/embedding.blood`, `src/transfer_match.blood`, or
  `src/ledger_store.blood`.
- **Eligible targets:** active, non-transfer, single `Uncategorized` counter-posting (plus expired
  holds), with zero prior posting-touching `change` rows (active or undone, so undoing a
  categorization is never re-applied). Pending rows are categorized, never used as evidence.
  Transfer-like targets hold in `Transfers in transit` for up to 3 days (`TRANSFER_HOLD_MAX_DAYS`)
  then resolve to `Payment` (`LoanPayment` tries Tier 3 first, else `Payment`; `AccountTransfer`
  and `OtherTransfer` — i.e., `TRANSFER_*` / `LOAN_DISBURSEMENTS` — never run Tier 3).
- **3-tier matching** (stops at the first tier with `>= 1` match; does not fall through on
  mixed/`SPLIT`, except `SPLIT` falls through to Tier 3 / default fallback in `hands_off`):
  - **Tier 1 (`merchant_id`, skipped when `provider_cat_skip_merchant_id`)** and **Tier 2
    (`descriptor_key`, preserving masked/cued last-4s):** all-dates (past, same-day, and future;
    no `row.date < target.date` restriction), **3 closest in date**, no in-batch self-chaining
    (order-independent), **`user_owned` beats `pipeline`** whenever any user-owned match exists,
    and asymmetric 4-vote history (`CatVote`: `Category`, `Split`, `Transfer`, `Payment`).
  - **Tier 3 (Hybrid `potion-base-8M` `int8` + lexical match, no history needed; replaces the old
    `category_detailed`-history tier):** combines cosine similarity from the local `RBEM` v1
    `int8` static-embedding model (`src/embedding.blood`, `data/potion-base-8m-i8.bin`) with the
    IDF-weighted lexical score via `0.65 * max(0, emb_cos) + 0.35 * min(1, lex_score / 50)`,
    falling back to lexical-only when no model is loaded. The lexical scorer weights provider
    `category_detailed` suffix (`3.0`), `category_primary` (`1.5`), injected `category_description`
    (`1.0`, supplied by `provider_category_hint`), and `descriptor_key` (`0.5`) against each open
    direction-eligible workspace category's `name` (`4.0`), `parent.name` (`2.5`), and
    `description` (`1.2`) with stemming, ~33 synonym groups (`0.65×`), IDF weighting, and parent
    fallback when a child has 0 own hits. Works on any custom categories (zero hardcoded category
    IDs).
- **Workspace categorization modes (`workspace.categorize_mode`):** configured via
  `PATCH /api/v1/workspaces/{ws}` (and optionally overridden per call via `mode` on
  `POST /transactions/categorize` / MCP `transactions_categorize`):
  - `hands_off` — requires both open `default_expense_category_id` and
    `default_income_category_id` (`409` on deleting or closing an assigned default category);
    uses a noise floor of `0.15`, else falls back to the direction's default category; `SPLIT`
    falls through to Tier 3 / default fallback; `AccountTransfer`/`OtherTransfer` never run Tier 3
    (3-day hold → `Payment`), and `LoanPayment` tries Tier 3 then falls back to `Payment`.
  - `balanced` (default) — `0.35` / `0.08` (score / margin) on ongoing syncs, and a `0.15` floor
    on `initial_sync` (when `cursor_before IS NULL`); leaves lower-confidence matches as
    `Uncategorized` (`skipped_low_confidence_count`).
  - `hands_on` — `0.55` / `0.12` (score / margin) on all syncs, leaving the rest as
    `Uncategorized` for review.
- **Writes:** `UpdatePosting` + `TransactionOp.Log` (`"Category: Parent > Child (...)"`, including
  Tier 3 score/confidence) in one undoable `pipeline` batch (`"Categorized N transaction(s)"`).

Multi-currency & FX (Phase 0 + Phase 1):
- **Per-commodity balance invariant:** `∀c: SUM(amount) == 0` in every transaction. Categories,
  system accounts, and brokerages have `account.commodity = NULL` (multi-commodity).
- **Foreign spends:** 2 postings in the native commodity plus store-projected
  `posting.base_amount` (in `workspace.currency`, `NULL` if the rate is missing, using
  largest-remainder allocation per commodity block).
- **Transfers (`POST /transfers/link`):** same-currency transfers stay 2 + 2 postings via
  `Transfers in transit`. Cross-currency transfers write 6 postings total: 2 on the clearing leg
  via `Transfers in transit`, and 4 on the swap leg closing `Transfers in transit` and swapping
  through `Conversions` (avoiding any in-flight net-worth dip).
- **Valuation:** `GET /spending` and `GET /categories` sum historical `base_amount` (`tx.date`
  rate; `GET /spending` also reports `unpriced_commodities`). Flat `CategorySpendingRow` includes
  `parent_id`; `GET /spending?group_by=parent` (and MCP `spending` `group_by`) returns
  `SpendingGroupRow` with `amount = direct_amount + sum(children)` and an explicit `"Other"` child
  row (`direct: true`) whenever a parent group has direct spend so `children` always sum to
  `amount`. `GET /accounts` values assets and liabilities at the latest spot rate (no `as_of`
  param), while `GET /balances/summary` accepts `?as_of=` for spot-rate valuation (neither uses
  `SUM(base_amount)`).

Account delete vs. category delete (both soft-delete via `AccountOp.Update` setting
`deleted_at`):
- Deleting an `asset`/`liability` account (`DELETE /accounts/{id}`, both synced and manual)
  writes `AccountOp.Update` (`deleted_at`) on the account, deletes its primary transactions
  directly from `"transaction"` and `posting` (no per-transaction delete `Update` spam), auto-unlinks any
  transfer counterpart legs back to `Uncategorized`, and reassigns non-primary legs to
  `Uncategorized` (or `?reassign_to=`). Manual accounts remain undoable from Activity in one
  atomic batch (re-projected on undo). For synced accounts, it also deletes
  `source_transaction` and `balance_snapshot` rows and sets those transactions'
  `change.active = 0` (not undoable from Activity; restore via `POST /accounts/{id}/restore`).
- Deleting an `income`/`expense` category reassigns all its postings to `Uncategorized` (or
  `?reassign_to=`) without deleting transactions (undoable in one atomic batch). Deleting or
  closing a category assigned as a workspace default (`default_expense_category_id` /
  `default_income_category_id`) returns `409 Conflict`.

Re-link and deleted-account sync semantics (strict 1-to-1 `source_account` ↔ `account`):
`sync_find_account` step 1 (`external_id`) still matches deleted accounts, keeping
same-connection syncs suppressed; `plan_sync` keeps updating `source_account` for
`ledger_deleted` accounts and skips incoming transactions and balance snapshots. Steps 2 and 3
(`persistent_account_id`, `mask`) skip deleted accounts so a new connection creates a fresh
`sacc_2` → `acc_2`.

The legacy eight-table overlay/rule/materialized layer is dropped, and there is no invite
table (multi-user workspace invites remain deferred). There are no v1 `schema.blood`,
`query.blood`, `plaid_sync.blood`, `auth.blood`, `workspaces.blood`, or `workspace.blood`
modules; the v2 modules are the only implementation.

## Typed domain and effect boundaries

`src/domain.blood` defines phantom-typed IDs (`Id<Tag>` for users, workspaces, connections,
accounts, transactions, sync runs, and external ids), validated values (`Currency`, `Money`,
`IsoDate`), provider-neutral enums (`ProviderKind`, `ProviderSecret`, `SyncCursor`,
`SyncTarget`, `ConnectStart`, `ConnectFinish`, `ConnectionStatus`, `TxStatus`), normalized
records (`NormAccount`, `NormBalance`, `NormTx`, `SyncBatch`), a linear `SyncLease`, and
flat `DomainError` / `AuthError` / `ProviderError` types.

Business logic depends only on injected services declared in `needs { ... }`:

- `sql.Db` — the sole database seam. When `DATABASE_URL` is set, production wires
  `PlanetScaleMySql` (`src/planetscale_mysql.blood`, PlanetScale MySQL/Vitess over HTTPS JSON);
  otherwise it wires local `sql_sqlite.SqlitePool(path, 4)` (`bsqlite`). Tests use
  `sql_sqlite.MemoryDb` with `std.sys.MemFs`. Parameterized `sql.*` helpers and
  `sql.tx`/`sql.tx_write` keep sync writes atomic.
- `http.Client` — outbound HTTP for Plaid, Frankfurter v2 FX rates, and upstream OIDC
  discovery/token/JWKS calls. Production wires `PlaidClientLive`, `FxClientLive`, and
  `OidcClientLive` over `http.ClientFetch`; tests use `PlaidClientStub`, `FxClientStub`, and
  `OidcClientStub`.
- `FxClient` — FX rate provider boundary (`FxClientLive` in production for ECB rates via
  Frankfurter v2; `FxClientStub` in tests).
- `std.sys.Clock` — timestamps, expiry checks, and UUIDv7 time bits.
- `std.sys.Random` — UUIDv7 entropy, opaque tokens, and encryption IVs.
- `Embedder` — local static-embedding boundary (`EmbedderLive` when the `RBEM` v1 model is
  loaded; `EmbedderNone` when no model is loaded or for lexical-only fallback/tests).
- `PlaidWebhookCache` — shared in-memory JWK cache (`PlaidWebhookCacheLive`) used by
  `verify_plaid_webhook_cached`; verification occurs before parsing webhook JSON.
- `std.sys.Fs` — the SQLite layer/root and the web shell (`web/dist` static assets) need
  filesystem authority.

Crypto and encoding helpers (`src/crypto.blood`: SHA-256, AES-256-GCM secret envelopes,
`CryptoKeys` key rotation) are pure apart from `std.sys.Random` for IVs.

## Modules

- `src/types.blood` — shared `WorkspaceRole`, `SyncTrigger`, `SyncRunStatus`, `ConnectMode`,
  `AppError`, and prefixed UUIDv7 `new_id`.
- `src/domain.blood` — typed provider-neutral domain core (including `ProviderCategoryKind`) and normalized sync records.
- `src/default_categories.blood` — 46 default income/expense categories seeded into new workspaces and on `dev/reset`.
- `src/pfc_taxonomy.blood` — 127 official Plaid PFCv2 descriptions, consulted only via `provider_category_hint` in `src/provider_plaid.blood`.
- `src/embedding.blood` — pure-Blood `RBEM` v1 `int8` static-embedding loader, WordPiece
  tokenizer, sum pooling, and cosine similarity.
- `data/potion-base-8m-i8.bin` — ~7.7 MB MIT `minishlab/potion-base-8M` static-embedding model
  (`29,523 × 256` `int8`), loaded once at startup via `EMBEDDING_MODEL_PATH` (default
  `data/potion-base-8m-i8.bin`).
- `tools/pack_potion/` — standalone Blood tool that builds `data/potion-base-8m-i8.bin`
  (`RBEM` v1 `int8`) from `minishlab/potion-base-8M`.
- `tools/synth/` — standalone Blood synthetic data tool (including `render-plaid`).
- `tools/seed/` — standalone Blood workspace seeding tool (including `--plaid`).
- `src/transfer_match.blood` — pure, rules-only, zero-AI transfer matcher + one-sided transfer
  hold check (`tm_looks_like_transfer_hold`), ported from Cost's `cost-match`.
- `src/rules.blood` — pure structural rules engine (validation, matchers, `priority DESC, id ASC`
  precedence, and the 3 structural actions: `wait_for_link`, `ask`, `transfer`), ported from
  Cost's `docs/rules.md`.
- `src/recurring.blood` — pure recurring-series and installment (`N/T` & BNPL) detector across 6
  cadences with exact `Decimal` amounts, ported from Cost's `recurring.rs`.
- `src/patterns.blood` — pure read-only pattern envelope (`radiant.pattern/1`), `RecurringDetector`
  (`"recurring"`), deterministic `pat_<24 hex>` IDs, per-commodity `recurring_totals`, and all 18
  reserved `PatternKind` variants, ported from Cost's `patterns.rs`.
- `src/rules_patterns_store.blood` — `sql.Db` persistence for `rule` (CRUD, evaluation loading,
  `dev/reset` cleanup) and read-only ledger loading for on-the-fly pattern queries.
- `src/inbox.blood` — pure Inbox & Proposals core (`ProposalKind`, `ProposalStatus`,
  `ProposalPayload`, `Proposal`, deterministic `prop_<24 hex>` SHA-256 IDs, and
  `build_inbox_items`).
- `src/inbox_store.blood` — `sql.Db` persistence for `proposal` (upsert, list, accept/reject,
  auto-withdrawal on user edits/links, `dev/reset` cleanup) and workspace review-inbox loading.
- `src/loans.blood` — pure Loans & Escrow core (`Loan`, `EscrowStep`, `LoanChange`,
  `LoanChangeReason`, `loan_rule_id`, `decide_link_loan_payment`, and `plan_loans` fixpoint +
  `loan_change` planner).
- `src/loans_store.blood` — `sql.Db` persistence for `loan` (CRUD, escrow schedule, payment
  linking, `match_loans`, auto `RuleOrigin.Loan` `wait_for_link` rule, undo stripping, and
  `dev/reset` cleanup).
- `src/payee_clean.blood` — pure, on-demand payee display-name cleaner (Cost's full `clean_payee`
  / `chosen_payee`; never runs on import).
- `src/refund.blood` — pure classify-time refund matcher and calendar-month rule (120-day window,
  no `refund_of` column, proportional splits via `allocate_decimal_by_weights`).
- `src/ledger_extras_store.blood` — `sql.Db` store helpers for auto opening balances
  (`ledger_ensure_opening_balances`), on-demand payee cleanup, and `GET /spending` parent rollup.
- `src/categorize.blood` — pure, deterministic 3-tier auto-categorizer (history + hybrid
  `potion-base-8M` `int8` embedding and IDF-weighted word & synonym Tier 3, with `hands_off`,
  `balanced`, and `hands_on` modes).
- `src/schema_v2.blood` — 26-table idempotent SQLite DDL (`init_schema_v2`) and MySQL/Vitess
  DDL (`SCHEMA_V2_MYSQL_SQL`).
- `src/planetscale_mysql.blood` — `PlanetScaleMySql` `sql.Db` adapter for PlanetScale
  MySQL/Vitess over HTTPS JSON, configured via `DATABASE_URL`.
- `src/crypto.blood` — hashing, AES-256-GCM sealing/opening, and versioned `CryptoKeys`.
- `src/auth_v2.blood` — users, sessions, read-only API token verification, workspaces
  (including rename), members, connect-token peek, and RBAC.
- `src/oauth.blood` — OIDC login against `account.anoma.ly` (discovery, PKCE, ES256 ID-token
  and JWKS verification, user provisioning), MCP OAuth 2.1 authorization server (DCR, PKCE
  S256 codes, rotating `rdm1.` access/refresh tokens, revocation), and RFC 8628 Device Flow.
- `src/plaid_client.blood` / `src/provider_plaid.blood` — typed Plaid HTTP client and the
  provider boundary: typed connect start/finish, normalized sync pull, disconnect, and
  `provider_category_hint` (isolating Plaid PFCv2 codes into `ProviderCategoryKind` + description).
- `src/plaid_webhook.blood` — ES256 Plaid webhook verification and shared JWK cache service.
- `src/fx_client.blood` / `src/fx.blood` — `FxClient` service (`FxClientLive` / `FxClientStub`)
  for Frankfurter v2 ECB rates, and global `fx` rate storage, lookup, and refresh logic.
- `src/sync.blood` — pure sync planner, connection handoff/save, linear `SyncLease` lifecycle
  (`acquire_sync_lease`, `commit_sync`, `fail_sync`, `v2_disconnect_connection`), webhook/cron
  dirty helpers, `run_sync` / `run_sync_with_emb`, and `drain_dirty_connections` /
  `drain_dirty_connections_with_emb` / `drain_dirty_connections_background_with_emb` (using
  `run_sync_with_emb` + best-effort `sync_refresh_fx_and_rematch`, which re-runs `ledger_match_transfers` when FX refresh re-projects `> 0` rows; `commit_sync` projects touched rows incrementally via `lg_sync_source_incremental_in_tx` inside its single `sql.tx_write`).
- `src/queries.blood` — typed v2 read queries for connections, sync runs, source mirror
  accounts/balances/transactions, and ledger views.
- `src/http_api.blood` — v2 HTTP routes, bearer/cookie/OAuth token auth, workspace RBAC,
  OIDC login, OAuth consent/device pages, Plaid webhook intake (which only marks dirty/reauth
  and never syncs inline), web shell routes, and JSON views.
- `src/web_shell.blood` — static assets from `web/dist`, HTML shell boot injection
  (`radiant-boot`), `/__RADIANT_BASE__` rewriting, Markdown negotiation/agent quickstart
  (`/index.md`), and security headers.
- `src/mcp.blood` — MCP JSON-RPC over `POST /mcp` exposing 44 clean, unprefixed tools
  (no `ledger_` prefix, no source mirror reads): sync (5), accounts (5), categories (4),
  transactions (9), transfers/undo/reports (5), rules (4), patterns (2), inbox/proposals (4),
  and loans (6).
- `src/main.blood` — native entrypoint wiring `PlanetScaleMySql` (when `DATABASE_URL` is set)
  or local `SqlitePool`, `ClientFetch`, `PlaidClientLive`, `FxClientLive`, OIDC client, `PlaidWebhookCacheLive`,
  `Embedder` (`EmbedderLive` / `EmbedderNone`), schema init, one-time startup loading of
  `data/potion-base-8m-i8.bin` via `EMBEDDING_MODEL_PATH` (default
  `data/potion-base-8m-i8.bin`), the background webhook drainer (`WEBHOOK_DRAIN_INTERVAL_SECS`,
  default `15`, `0` disables), and `http.serve_service` serving both the API and the
  built web shell.

## HTTP surface

92 REST routes (`0..91`):

- `GET /health` — `{"ok":true,"service":"radiant-blood"}`.
- `POST /webhooks/plaid` — verified with the cached JWK service, updates reauth/dirty state,
  returns `200 {"ok":true}` immediately (no inline sync; dirty connections are drained by
  `drain_dirty_connections_with_emb` / `drain_dirty_connections_background_with_emb` every
  `WEBHOOK_DRAIN_INTERVAL_SECS`, default `15`, `0` disables).
- `GET /api/v1/me` — current session user and workspace memberships/roles.
- `GET/POST /api/v1/workspaces`, `PATCH /api/v1/workspaces/{ws}` (rename, optional `currency`,
  `categorize_mode`, `default_expense_category_id`, `default_income_category_id`; `hands_off`
  requires both open default categories),
  `GET /api/v1/workspaces/{ws}/members`, `GET/POST /api/v1/workspaces/{ws}/tokens`,
  `DELETE /api/v1/workspaces/{ws}/tokens/{id}`.
- Provider-neutral connections:
  `POST /api/v1/workspaces/{ws}/connections/handoff`,
  `POST /api/v1/workspaces/{ws}/connections/start`,
  `POST /api/v1/workspaces/{ws}/connections/finish`,
  `GET /api/v1/workspaces/{ws}/connections`,
  `POST /api/v1/workspaces/{ws}/connections/{id}/sync`,
  `DELETE /api/v1/workspaces/{ws}/connections/{id}`.
- Ergonomic personal-finance API under `/api/v1/workspaces/{ws}/`:
  `/accounts`, `POST /api/v1/workspaces/{ws}/accounts/{id}/transactions/import`,
  `/categories`, `/transactions`,
  `POST /api/v1/workspaces/{ws}/transactions/categorize` (optional `{ dry_run?: bool, mode?: "hands_off" | "balanced" | "hands_on" }`, replacing `guess`),
  `POST /api/v1/workspaces/{ws}/transactions/clean-payees` (on-demand only, never on import; optional `{ transaction_ids?, dry_run? }`, one undoable `user` batch),
  `DELETE /api/v1/workspaces/{ws}/transactions/{id}`,
  `POST /api/v1/workspaces/{ws}/transactions/{id}/restore`,
  `/transactions/{id}/splits`, `/transactions/{id}/journal`, `/transfers/link`,
  `POST /api/v1/workspaces/{ws}/transfers/match` (optional `{ dry_run?: bool }`),
  `GET/POST /api/v1/workspaces/{ws}/rules`,
  `PATCH/DELETE /api/v1/workspaces/{ws}/rules/{id}`,
  `GET /api/v1/workspaces/{ws}/patterns?as_of=&detector=&kind=&include_ended=`,
  `GET /api/v1/workspaces/{ws}/patterns/{id}?as_of=`,
  `GET /api/v1/workspaces/{ws}/inbox`,
  `GET /api/v1/workspaces/{ws}/proposals`,
  `POST /api/v1/workspaces/{ws}/proposals/{id}/accept`,
  `POST /api/v1/workspaces/{ws}/proposals/{id}/reject`,
  `GET /api/v1/workspaces/{ws}/loans, PUT /api/v1/workspaces/{ws}/loans/{id}`,
  `POST /api/v1/workspaces/{ws}/loans/{id}/escrow, DELETE /api/v1/workspaces/{ws}/loans/{id}`,
  `POST /api/v1/workspaces/{ws}/loans/{id}/link`,
  `POST /api/v1/workspaces/{ws}/loans/match`,
  `GET /api/v1/workspaces/{ws}/activity` (merges `batch` and `sync_run` tables, which remain
  separate in the DB; supports `?kind=all|edit|sync`, `?connection_id=`,
  `?include_empty=true|false`, `?limit=`; returns `undoable`, `undo_blocked_reason`, and
  `ActivityItem.skipped_deleted_count`, rendered as `N skipped (deleted)` and kept visible when
  `include_empty=false`),
  `POST /api/v1/workspaces/{ws}/activity/{id}/undo` (at most once per batch; toggles
  `change.active` on the root `user` or `pipeline` batch; `409` on double-undo, overlapping later active edit or
  cross-entity conflict, or sync run ID; redo is undoing the undo batch),
  `POST /api/v1/workspaces/{ws}/fx/refresh` (global ECB via Frankfurter v2),
  `/balances/summary`, and `/spending`.
  All REST and MCP monetary amounts are strict JSON decimal strings in major units
  (e.g. `"-50.00"`). `GET /spending` and `GET /categories` sum historical `base_amount` at the
  `tx.date` rate (`GET /spending` also reports `unpriced_commodities`, includes `parent_id` on flat
  `CategorySpendingRow`, and accepts `?group_by=parent` to return `SpendingGroupRow` with
  `amount = direct_amount + sum(children)` plus an explicit `"Other"` child row with
  `direct: true` whenever a parent group has direct spend so `children` always sum to `amount`);
  `GET /accounts` values assets/liabilities at the latest spot rate (no `as_of` param), while
  `GET /balances/summary` accepts `?as_of=` for spot-rate valuation (never `SUM(base_amount)`).
  `POST /transactions` (and MCP `transaction_create`) requires a stable `external_id`
  (`<= 191` chars), stored in `TransactionOp.Create` (which carries no separate external account
  field and reads the primary posting's `account_id`) and projected onto `NOT NULL`
  `transaction.account_id` + nullable `transaction.external_id`, unique via
  `uq_transaction_manual_ext` (`UNIQUE (workspace_id, account_id, external_id)`). Re-importing an
  existing `(account_id, external_id)` via `POST /transactions` or
  `POST /accounts/{id}/transactions/import` follows Option 1 (`decide_reimport_manual`): if
  already deleted (`deleted_at IS NOT NULL`), it is a quiet no-op (matching bank sync, no `409`);
  if unchanged vs the latest active `Create`, it is a quiet no-op (0 `change` rows); if changed
  (same commodity; `409` on commodity mismatch), it appends a new `TransactionOp.Create` reusing
  the original `p1`/`p2` posting IDs so user edits stay intact and the re-import batch is
  undoable. Undoing the original `Create` batch deletes the row and frees `external_id` for clean
  re-import (`opening_balance` still sets `account_id` to the primary ledger `account.id` and
  leaves `external_id` as `NULL`).
  `POST /api/v1/workspaces/{ws}/accounts/{id}/transactions/import` (and MCP
  `transactions_import`) accepts
  `{ transactions: [{ external_id, date, amount, commodity?, payee?, category_id?, notes? }] }`
  (max `500` per request; posted-only — rejects `pending: true` with `400`; rejects duplicate
  `external_id` within the same request with `400`; `category_id` only, no name
  auto-resolution). It runs in one atomic DB transaction with batched SQL inserts under one
  undoable `batch_id` (or `null` if 0 rows added/updated) and returns
  `{ batch_id, added_count, updated_count, skipped_existing_count, skipped_deleted_count }`.
  `GET /accounts?include_deleted=true` includes deleted synced accounts still reported by an
  active connection (`deleted_at IS NOT NULL`, `source_account.removed_at IS NULL`,
  `connection.disconnected_at IS NULL`), with `deleted_at`, `transaction_count`, and
  `institution_name`.
  `DELETE /accounts/{id}` works for both synced and manual accounts (refusing system accounts;
  auto-unlinks transfers and reassigns non-primary legs to `Uncategorized`, or
  `?reassign_to=<id>`). For synced accounts, it also deletes `source_transaction` and
  `balance_snapshot` rows and sets those transactions' `change.active = 0` (not undoable from
  Activity; restore via `POST /accounts/{id}/restore`); manual accounts remain undoable from
  Activity. `POST /api/v1/workspaces/{ws}/accounts/{id}/restore` clears `deleted_at` and
  `closed`, and resets `connection.sync_cursor_json = NULL` + `sync_dirty = 1` so the next sync
  reloads available history.
  `DELETE /categories/{id}` soft-deletes via `AccountOp.Update` (`deleted_at`) in one undoable
  atomic batch, accepts optional `?reassign_to=<id>` (defaulting to `Uncategorized`), refuses
  system accounts, and returns `409` (along with closing via `PATCH`) for an assigned workspace
  default category.
  `POST /transactions/batch` applies an atomic multi-transaction patch under one undoable
  `batch_id`. `PATCH /transactions/{id}` and `POST /transactions/batch` (plus MCP
  `transaction_update` and `transactions_batch_update`) accept `deleted: bool` (in addition to
  `DELETE /api/v1/workspaces/{ws}/transactions/{id}` and
  `POST /api/v1/workspaces/{ws}/transactions/{id}/restore`). REST and MCP transaction endpoints
  track only `pending` and `deleted_at` (no `reconciled`/`cleared`/`uncleared` status), and accept
  optional `?include=postings` and `?include=logs` (combinable as `?include=postings,logs`; MCP
  `transactions_list` accepts `include_logs`). `LedgerTransactionView` always includes
  `latest_log` (most recent active `TransactionOp.Log.message`, loaded in one batched `IN (...)`
  query per page, omitted when empty); `GET /transactions/{id}` and MCP `transaction_get` always
  include full `logs`. `GET /transactions` (and MCP `transactions_list`) accepts
  `?include_deleted` and `?expand_splits=true` (default `false`) to expand split transactions
  into one flat row per matching non-primary posting, setting `split_id` on expanded split slices
  and `splits: null`.
- Source mirror reads under `/api/v1/workspaces/{ws}/source/`: `GET /source/accounts`,
  `GET /source/balances/summary`, `GET /source/balances/history`, `GET /source/transactions`,
  and `GET /source/transactions/{tx_id}`.
- Dev-mode-only: `POST /api/v1/workspaces/{ws}/dev/plaid-sync` (`404` when `dev_mode` is off;
  requires `.Admin`).
- Auth and OAuth:
  - OIDC sign-in with `account.anoma.ly` (discovery, state/nonce/browser binding, ES256
    verification, user upsert and personal workspace provisioning).
  - MCP OAuth 2.1 authorization server: dynamic client registration (DCR), PKCE S256
    authorization codes, rotating `rdm1.` access/refresh tokens, revocation, and consent UI
    at `/oauth/authorize`.
  - RFC 8628 Device Flow: `POST /api/v1/auth/device` starts a device authorization, `/device`
    approves or denies the user code, and token polling issues `rdm1.` tokens.
- Web SPA and agent docs served by Blood from `web/dist`:
  - `/` HTML shell with `/__RADIANT_BASE__` rewritten to the configured base path and boot
    state injected as `<script id="radiant-boot" type="application/json">`.
  - Static assets (`scheme.js`, `favicon.svg`, `/assets/*`), one-click Plaid connect at
    `/connect/{token}`, and agent quickstart Markdown at `/index.md` (also returned when
    `Accept` prefers `text/markdown`).
- `POST /mcp` — exposes 44 clean, unprefixed tools:
  - Sync (5): `workspaces_list`, `connections_list`, `connection_create_handoff`,
    `connection_sync`, `activity_list`.
  - Accounts (5): `accounts_list` (with `include_deleted`), `account_create`, `account_update`,
    `account_delete`, `account_restore`.
  - Categories (4): `categories_list`, `category_create`, `category_update`,
    `category_delete`.
  - Transactions (9): `transactions_list` (with `include_deleted` and `expand_splits`, default
    `false`), `transaction_get`, `transaction_create`, `transaction_update` (with `deleted: bool`),
    `transaction_split`, `transactions_batch_update` (with `deleted: bool`),
    `transactions_import`, `transactions_categorize`, `transactions_clean_payees`.
  - Transfers, Undo & Reports (5): `transfer_link`, `transfers_match`, `batch_undo`,
    `balances_summary`, `spending` (with `group_by`).
  - Rules (4): `rules_list`, `rule_create`, `rule_update`, `rule_delete`.
  - Patterns (2): `patterns_list`, `pattern_get`.
  - Inbox & Proposals (4): `inbox_list`, `proposals_list`, `proposal_accept`, `proposal_reject`.
  - Loans & Escrow (6): `loans_list`, `loan_set`, `loan_set_escrow`, `loan_delete`, `loan_link_payment`, `loans_match`.

## Web SPA (monorepo `web/`)

The repository is a monorepo: `web/` holds the SolidJS + Vite SPA (`@opencode/ui` components)
and its committed build output in `web/dist`. Blood serves `web/dist` directly through
`src/web_shell.blood`: it rewrites `/__RADIANT_BASE__` in `index.html` to the base path,
injects `<script id="radiant-boot" type="application/json">` with the page/user/workspace
boot payload before `</head>`, serves hashed assets with immutable caching, and sets
hardened HTML headers (CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`).

Pages cover the landing page, workspace app (Accounts, Inbox, Activity, Settings, plus a dev-mode Transactions tab), one-click
`/connect/{token}` handoff, OAuth consent (`/oauth/authorize`), Device Flow approval
(`/device`), and notices. `/index.md` serves the agent Markdown quickstart.

## Package wiring

Blood 0.0.30 resolves first-party packages lockstep with the active toolchain via
`Dep { source: .Blood }` from `https://github.com/anomalyco/blood.git` (`v0.0.30`) via
`package.lock`. `workspace.blood` lists only `["."]`; the `vendor` directory is completely
removed (there is no vendored `pkg/` or `vendor` directory). `blood pkg lock` / `blood pkg update`
pins the exact official package trees in `package.lock`, and `blood pkg fetch` materializes them
in the package cache (`$BLOOD_PKG_CACHE`, default `~/.cache/blood/v1/pkgs`, alongside the
query-v2 store and shared object cache under `$XDG_CACHE_HOME/blood`).

All 10 locked dependencies (`decimal`, `sql`, `sql.sqlite`, `bsqlite`, `http`, `html`, `tls`,
`tls.io`, `schedule`, and `verify`) resolve via `source: .Blood` from
`https://github.com/anomalyco/blood.git` (`v0.0.30`) in `package.lock`. In `package.blood`,
`deps` declares `decimal` (with no capabilities), `sql` (`[.Clock]`),
`sql.sqlite` and `bsqlite` (`[.Clock, .Fs, .Random, .Stdio]`), `http`
(`[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]`), `tls` (`[.Fs]`), and `tls.io`
(`[.Fs, .Net]`), `grants` declares
`Grant { via: ["http", "schedule"], source: .Blood, caps: [.Clock] }` for `http`'s transitive
`schedule` dependency, and `test_deps` declares `verify` (with no capabilities). `main()` in
`src/main.blood` (and `tools/seed/src/main.blood`) provides `tls.Unaudited` for `tls.Tls`,
required by `http.Client.Reactor` and `http.ClientFetch` since Blood 0.0.27 (`tls.awslc` is the
optional FFI alternative).

Blood supports a project-local compiler pin via `toolchain: "0.0.30"` in `workspace.blood` (or a
standalone `package.blood`, written by `blood toolchain use 0.0.30`; no `.toml` file is used).
Override with `BLOOD_TOOLCHAIN=local` when running an isolated toolchain directly.

### Recommended build and test flags (Blood 0.0.30)

- Run with `RAYON_NUM_THREADS=4 BLOOD_JOBS=4 BLOOD_THREADS=4` (on 8-vCPU/16 GB workers, `JOBS=4`
  beats `JOBS=8` on fresh-store builds because `JOBS=8` hits query-pool contention during `check`,
  and stays around ~2.4–2.6 GiB peak RSS). Guard worker runs with
  `systemd-run --user --scope -q -p MemoryMax=10500M -p MemorySwapMax=0`.
- Keep `XDG_CACHE_HOME` (and `BLOOD_PKG_CACHE`) persistent across runs so the definition-granular
  query-v2 store, verdict cache, and shared object cache stay warm (1-line body edits in
  `src/ledger_store.blood` take ~0.24s for `blood check` and ~6–7s for `blood build --dev`).
- Batch multiple test files into a single `blood test` invocation using the default native engine
  (and `BLOOD_TEST_COHORT=1` for slightly faster multi-file runs). Avoid `BLOOD_TEST_VM=1` for
  speed on `radiant-blood`'s pure tests (lower RSS, ~2.2x slower wall time than native). Use
  `BLOOD_TEST_PROFILE=1` and `--self-profile` to inspect phase timings, and
  `BLOOD_NO_VERDICT_CACHE=1` when forcing re-execution of cached passing tests.
