# radiant-blood architecture

`radiant-blood` is a Blood 0.0.21, provider-neutral bank-sync server. It is a typed source
mirror of provider data (Plaid today) with OIDC sign-in against `account.anoma.ly`, slim
browser sessions, workspace API tokens, MCP OAuth 2.1 authorization, RFC 8628 Device Flow,
RBAC, encrypted provider credentials, an atomic lease-based sync engine, typed read queries,
a double-entry personal-finance ledger, a SolidJS web SPA served by Blood, and thin HTTP/MCP
surfaces. The database is SQLite; all application code talks to it through `sql.Db`, never to
the SQLite adapter or `bsqlite` directly.

Deferred work (downstream incremental feeds, additional providers, production SQL adapter,
multi-user workspace invites, multi-currency ledger & FX, and bulk manual transaction import)
lives in [docs/deferred.md](deferred.md).

## Database: 21 provider-neutral tables

All schema creation lives in `src/schema_v2.blood` (`init_schema_v2()`), which is idempotent
and creates exactly these 21 tables and their indexes:

### Identity and access (5)

- `user` — external identity keyed by `(issuer, sub)`, with profile and disabled state.
- `session` — browser sessions keyed by hashed bearer token, with expiry and revocation.
- `api_token` — workspace-scoped hashed `rdt1_*` bearer tokens with role, expiry, and revocation.
  Verification is strictly read-only.
- `workspace` — tenant boundary with unique slug, display name, base currency, and soft delete.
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
- `source_account` — normalized account records keyed by `(workspace_id, provider,
  external_id)`, with `persistent_account_id`, `holder_category`, `apy`, `batch_id` (indexed
  via `idx_source_account_batch`, set on `INSERT` only and never overwritten on update), and
  balances. Manual `asset`/`liability` accounts also get a `source_account` row with
  `provider = 'manual'` and nullable `connection_id`, `institution_id`, and `institution_name`.
  `current_balance` is a signed minor-unit integer: negative for liabilities
  (`credit`/`loan`) and positive for asset accounts; `available_balance` and `credit_limit`
  are positive magnitudes. Deduplication checks `external_id`, then
  `persistent_account_id`, then `(institution_id, mask, type)`.
- `balance_snapshot` — change-only time-series balance captures per `source_account_id`
  (matching `account.source_account_id`).
- `source_transaction` — normalized root transactions (both bank-synced and manual, with
  nullable `connection_id` for `provider = 'manual'`) keyed uniquely per account by
  `uq_source_tx_ext (workspace_id, provider, source_account_id, external_id)`, linked to
  `source_account` via `source_account_id`, and stamped with `batch_id` (indexed via
  `idx_source_tx_batch`, set on `INSERT` only and never overwritten on upsert). `amount` is
  normalized
  `+inflow / -outflow`, with typed status JSON (pending/posted/superseded/removed),
  `merchant_name`, `merchant_name_raw` (no legacy `name` column; prefers provider
  `original_description` and falls back to provider `name`), `category_primary`,
  `category_detailed`, `merchant_id`,
  `merchant_category_code`, `transaction_code`, `check_number`, `merchant_logo_url`,
  `merchant_website`, and nullable typed `meta_json` (`payment_channel`, `counterparties`,
  `location`, and `payment_meta` with `reference_number`, `payment_method`,
  `payment_processor`).
- `sync_run` — audit record for each connection sync: trigger, status, counts, cursor range,
  error, and timestamps.

### Double-entry ledger (4)

Every transaction (bank-synced and manual) has a `source_transaction` root, projected via
`reduce_transaction(id, source, changes)` (no `Option`). Accounts follow
`reduce(source?, changes)`: both synced and manual `asset`/`liability` accounts are rooted in
`source_account`, while only categories (`income`/`expense`/`equity`) use
`AccountOp.CreateAccount` in `change` (and the 4 system accounts are seeded directly). `change`
holds **only** user and undo edits (plus category `CreateAccount`); untouched synced rows still
have **0** rows in `change`.

Batch tracking and undo span both `source_*` and `change`: `source_account.batch_id` and
`source_transaction.batch_id` are set on `INSERT` only (never overwritten on update/upsert).
Backend syncs stamp `batch_sync_<run_id>` with 0 rows in `change`; manual creates stamp their
`batch_id` (shared with any `category_id`, `notes`, or `opening_balance` ops). `batch_undo`
reverts `change` rows **and** voids (`SetVoided(true)`) transactions whose initial
`source_transaction` belongs to that `batch_id`, and soft-deletes `source_account`s created in
that batch when no other active transactions remain (`409` if any posting is reconciled).
Undoing a sync does not rewind Plaid's cursor or revert in-place bank edits.

- `account` — rebuildable unified chart of accounts projected via `reduce(source?, changes)`,
  with kind `asset | liability | income | expense | equity`, optional `source_account_id`
  (present for all synced and manual `asset`/`liability` accounts; strict 1-to-1 with
  `source_account` via plain `uq_account_source (workspace_id, source_account_id)`, no MySQL
  virtual column, no `acc_<stem>_2` suffixing, and no restore-unlinked logic), optional
  `system_kind`, `closed`, and `deleted_at`. Categories also keep `closed`.
- `change` — unified insert-only event log enforced by SQLite triggers, recording
  `(entity_type, entity_id)` (indexed on `(workspace_id, entity_type, entity_id, id)`),
  `batch_id`, `batch_source`, and `op_json`. Covers `transaction` (projects to `"transaction"`
  and `posting`) and `account` (projects to `account`). `batch_source` in `change` is
  `user | undo` (no `import`, no `system`). `ChangeOp.CreateTransaction` is removed so
  `ChangeOp` has **11** variants; `AccountOp` has 6 (`CreateAccount` is for categories only).
  There are no bank-update or source-account-relink ops; undoing a `date`, `payee`, or account
  `name` edit emits `SetDate`, `SetPayee`, or `SetName` with the prior reduced value (matching
  Cost). `SetPostingStatus` pins `locked_amount` and `locked_date` when marking `reconciled`
  (and ignores source `Removed` while reconciled); unreconciling un-pins back to
  `source_transaction`.
- `"transaction"` — rebuildable header projection with `id`, `source_transaction_id`
  (`NOT NULL`), `date`, `payee`, `notes`, `pending`, and `voided`; there
  is no `refund_of` column and no `source_txn` table.
- `posting` — rebuildable balanced postings with `id`, `transaction_id`, `account_id`
  (pointing to ledger `account.id`), `amount`, `status`, `date`, `pending`, `primary`
  (boolean `0 | 1`, partial unique
  index `WHERE "primary" = 1`), and optional `transfer_id`. There is no `line_no`;
  `id` and `account_id` are never `NULL`; and `SUM(amount) == 0` per transaction.

`rebuild_workspace_ledger` rebuilds `account`, `"transaction"`, and `posting` from
`source_account` + `source_transaction` + `change` (plus the 4 system accounts).

Each workspace has four system accounts, seeded directly with 0 `change` rows unless renamed or
edited: `Uncategorized`, `Transfers in transit`, `Opening balances`, and
`Reconciliation differences`.

ID prefixes and order-independent pending → posted: source rows use 24-hex deterministic hashes
with distinct prefixes (`sacc_`, `stx_`, `snp_`); bridged ledger rows use clean `acc_`, `tx_`,
and `p_<stem>_1`/`p_<stem>_2` prefixes (no double-prefixing). `transaction.id` is derived from
`replaces_pending_ext_id ?? external_id` (`tx_<24-hex>`), with initial postings `p_<stem>_1`
and `p_<stem>_2`. `Posted` always beats `Pending` (including a late `Pending` arriving in a
later sync, marked `Superseded`); `Removed` only voids when no active `Posted`/`Pending` row
remains; split amount deltas route to `Uncategorized`.

Currency boundary: the v1 ledger is single-currency per workspace (`workspace.currency`).
`sync_source_to_ledger_batch` skips `source_account` and `source_transaction` rows whose
`currency` differs from `workspace.currency`, leaving them preserved in the source tables so
balances and spending never mix currencies.

Account delete vs. category delete (both soft-delete via `SetDeleted`, undoable in one atomic
batch, and return `409` if any posting is reconciled):
- Deleting an `asset`/`liability` account writes `SetDeleted` on the account, deletes its
  primary transactions directly from `"transaction"` and `posting` (no `SetVoided` spam;
  re-projected on undo), unlinks any transfer counterpart legs back to `Uncategorized`, and
  reassigns non-primary split legs to `Uncategorized` (or `?reassign_to=`).
- Deleting an `income`/`expense` category reassigns all its postings to `Uncategorized` (or
  `?reassign_to=`) without deleting transactions.

Re-link semantics (strict 1-to-1 `source_account` ↔ `account`): `sync_find_account` step 1
(`external_id`) still matches deleted accounts, keeping same-connection syncs suppressed; steps
2 and 3 (`persistent_account_id`, `mask`) skip deleted accounts so a new connection creates a
fresh `sacc_2` → `acc_2`.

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

- `sql.Db` — the sole database seam. Production wires `sql_sqlite.SqlitePool(path, 4)`; tests
  use `sql_sqlite.MemoryDb` with `std.sys.MemFs`. Parameterized `sql.*` helpers and
  `sql.tx`/`sql.tx_write` keep sync writes atomic.
- `http.Client` — outbound HTTP for Plaid and upstream OIDC discovery/token/JWKS calls.
  Production wires `PlaidClientLive` and `OidcClientLive` over `http.ClientFetch`; tests use
  `PlaidClientStub` and `OidcClientStub`.
- `std.sys.Clock` — timestamps, expiry checks, and UUIDv7 time bits.
- `std.sys.Random` — UUIDv7 entropy, opaque tokens, and encryption IVs.
- `PlaidWebhookCache` — shared in-memory JWK cache (`PlaidWebhookCacheLive`) used by
  `verify_plaid_webhook_cached`; verification occurs before parsing webhook JSON.
- `std.sys.Fs` — the SQLite layer/root and the web shell (`web/dist` static assets) need
  filesystem authority.

Crypto and encoding helpers (`src/crypto.blood`: SHA-256, AES-256-GCM secret envelopes,
`CryptoKeys` key rotation) are pure apart from `std.sys.Random` for IVs.

## Modules

- `src/types.blood` — shared `WorkspaceRole`, `SyncTrigger`, `SyncRunStatus`, `ConnectMode`,
  `AppError`, and prefixed UUIDv7 `new_id`.
- `src/domain.blood` — typed provider-neutral domain core and normalized sync records.
- `src/schema_v2.blood` — 21-table idempotent SQLite DDL (`init_schema_v2`).
- `src/crypto.blood` — hashing, AES-256-GCM sealing/opening, and versioned `CryptoKeys`.
- `src/auth_v2.blood` — users, sessions, read-only API token verification, workspaces
  (including rename), members, connect-token peek, and RBAC.
- `src/oauth.blood` — OIDC login against `account.anoma.ly` (discovery, PKCE, ES256 ID-token
  and JWKS verification, user provisioning), MCP OAuth 2.1 authorization server (DCR, PKCE
  S256 codes, rotating `rdm1.` access/refresh tokens, revocation), and RFC 8628 Device Flow.
- `src/plaid_client.blood` / `src/provider_plaid.blood` — typed Plaid HTTP client and the
  provider boundary: typed connect start/finish, normalized sync pull, and disconnect.
- `src/plaid_webhook.blood` — ES256 Plaid webhook verification and shared JWK cache service.
- `src/sync.blood` — pure sync planner, connection handoff/save, linear `SyncLease` lifecycle
  (`acquire_sync_lease`, `commit_sync`, `fail_sync`, `v2_disconnect_connection`), webhook/cron
  dirty helpers, `run_sync`, and `drain_dirty_connections`.
- `src/queries.blood` — typed v2 read queries for connections, sync runs, source mirror
  accounts/balances/transactions, and ledger views.
- `src/http_api.blood` — v2 HTTP routes, bearer/cookie/OAuth token auth, workspace RBAC,
  OIDC login, OAuth consent/device pages, Plaid webhook intake (which only marks dirty/reauth
  and never syncs inline), web shell routes, and JSON views.
- `src/web_shell.blood` — static assets from `web/dist`, HTML shell boot injection
  (`radiant-boot`), `/__RADIANT_BASE__` rewriting, Markdown negotiation/agent quickstart
  (`/index.md`), and security headers.
- `src/mcp.blood` — MCP JSON-RPC over `POST /mcp` exposing 23 clean, unprefixed tools
  (no `ledger_` prefix, no source mirror reads): sync (5), accounts (4), categories (4),
  transactions (6), and transfers/undo/reports (4).
- `src/main.blood` — native entrypoint wiring `SqlitePool`, `ClientFetch`, `PlaidClientLive`,
  OIDC client, `PlaidWebhookCacheLive`, schema init, and `http.serve_service` serving both
  the API and the built web shell.

## HTTP surface

- `GET /health` — `{"ok":true,"service":"radiant-blood"}`.
- `POST /webhooks/plaid` — verified with the cached JWK service, updates reauth/dirty state,
  returns `200 {"ok":true}` immediately (no inline sync).
- `GET /api/v1/me` — current session user and workspace memberships/roles.
- `GET/POST /api/v1/workspaces`, `PATCH /api/v1/workspaces/{ws}` (rename),
  `GET /api/v1/workspaces/{ws}/members`, `GET/POST /api/v1/workspaces/{ws}/tokens`,
  `DELETE /api/v1/workspaces/{ws}/tokens/{id}`.
- Provider-neutral connections:
  `POST /api/v1/workspaces/{ws}/connections/handoff`,
  `POST /api/v1/workspaces/{ws}/connections/start`,
  `POST /api/v1/workspaces/{ws}/connections/finish`,
  `GET /api/v1/workspaces/{ws}/connections`,
  `POST /api/v1/workspaces/{ws}/connections/{id}/sync`,
  `DELETE /api/v1/workspaces/{ws}/connections/{id}`,
  `GET /api/v1/workspaces/{ws}/sync-runs`.
- Ergonomic personal-finance API under `/api/v1/workspaces/{ws}/`:
  `/accounts`, `/categories`, `/transactions`, `/transactions/{id}/splits`,
  `/transactions/{id}/journal`, `/transfers/link`, `/batches` (merges `source_*` and `change`
  batches: `import | user | undo`; sync run audit records also live in `/sync-runs`),
  `/batches/{batch_id}/undo`, `/balances/summary`, and `/spending`.
  `POST /transactions` (and MCP `transaction_create`) requires a caller-supplied stable
  `external_id`, unique per account via `uq_source_tx_ext (workspace_id, provider,
  source_account_id, external_id)`; re-sending upserts/dedups cleanly (`opening_balance` uses
  `external_id = "opening"`).
  `DELETE /accounts/{id}` and
  `DELETE /categories/{id}` soft-delete via `SetDeleted` in one undoable atomic batch, accept
  optional `?reassign_to=<id>` (defaulting to `Uncategorized`), and refuse system accounts and
  reconciled postings (`409`).
  `POST /transactions/batch` applies an atomic multi-transaction patch under one undoable
  `batch_id`. Transaction endpoints accept optional `?include=postings`.
  `GET /transactions` (and MCP `transactions_list`) accepts `?expand_splits=true`
  (default `false`) to expand split transactions into one flat row per matching non-primary
  posting, setting `split_id` on expanded split slices and `splits: null`.
- Source mirror reads under `/api/v1/workspaces/{ws}/source/`: `GET /source/accounts`,
  `GET /source/balances/summary`, `GET /source/balances/history`, `GET /source/transactions`,
  and `GET /source/transactions/{tx_id}`.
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
- `POST /mcp` — exposes 23 clean, unprefixed tools:
  - Sync (5): `workspaces_list`, `connections_list`, `connection_create_handoff`,
    `connection_sync`, `sync_runs_list`.
  - Accounts (4): `accounts_list`, `account_create`, `account_update`, `account_delete`.
  - Categories (4): `categories_list`, `category_create`, `category_update`,
    `category_delete`.
  - Transactions (6): `transactions_list` (with `expand_splits`, default `false`),
    `transaction_get`, `transaction_create`, `transaction_update`, `transaction_split`,
    `transactions_batch_update`.
  - Transfers, Undo & Reports (4): `transfer_link`, `batch_undo`, `balances_summary`,
    `spending`.

## Web SPA (monorepo `web/`)

The repository is a monorepo: `web/` holds the SolidJS + Vite SPA (`@opencode/ui` components)
and its committed build output in `web/dist`. Blood serves `web/dist` directly through
`src/web_shell.blood`: it rewrites `/__RADIANT_BASE__` in `index.html` to the base path,
injects `<script id="radiant-boot" type="application/json">` with the page/user/workspace
boot payload before `</head>`, serves hashed assets with immutable caching, and sets
hardened HTML headers (CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`).

Pages cover the landing page, workspace app (Accounts, Activity, Settings), one-click
`/connect/{token}` handoff, OAuth consent (`/oauth/authorize`), Device Flow approval
(`/device`), and notices. `/index.md` serves the agent Markdown quickstart.

## Package wiring

Blood 0.0.21 resolves first-party packages lockstep with the active toolchain via
`Dep { source: .Blood }` from `https://github.com/anomalyco/blood.git` (`v0.0.21`) via
`package.lock`. `workspace.blood` lists only `["."]`; the `vendor` directory is completely
removed (there is no vendored `pkg/` or `vendor` directory). `blood pkg lock` pins the exact
official package trees in `package.lock` and `blood pkg fetch` materializes them under
`.blood/pkgs/` for `blood check`, `blood test`, and `blood build`.

All 8 dependencies (`sql`, `sql.sqlite`, `bsqlite`, `http`, `tls`, `tls.io`, `schedule`, and
`verify`) resolve via `source: .Blood` from `https://github.com/anomalyco/blood.git`
(`v0.0.21`) in `package.lock`. In `package.blood`, `deps` declares `sql` (`[.Clock]`),
`sql.sqlite` and `bsqlite` (`[.Clock, .Fs, .Stdio]`), `http`
(`[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]`), `tls` (`[.Fs]`), and `tls.io`
(`[.Fs, .Net]`), `grants` declares `Grant { via: ["http", "schedule"], caps: [.Clock] }` for
`http`'s transitive `schedule` dependency, and `test_deps` declares `verify` (with no
capabilities).
