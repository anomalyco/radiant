# radiant-blood architecture

`radiant-blood` is a Blood 0.0.13, provider-neutral bank-sync server. It is a lossless raw
mirror of provider data (Plaid today) with slim sessions, read-only workspace API tokens,
RBAC, encrypted provider credentials, an atomic lease-based sync engine, typed read queries,
a double-entry personal-finance ledger, and thin HTTP/MCP surfaces. The database is SQLite;
all application code talks to it through `sql.Db`, never to `pkg/bsqlite` directly.

Deferred work (downstream incremental feeds, additional providers, production SQL adapter,
and richer OAuth/invites) lives in [docs/deferred.md](deferred.md).

## Database: 16 provider-neutral tables

All schema creation lives in `src/schema_v2.blood` (`init_schema_v2()`), which is idempotent
and creates exactly these 16 tables and their indexes:

### Identity and access (5)

- `user` — external identity keyed by `(issuer, external_sub)`, with profile and disabled state.
- `session` — browser sessions keyed by hashed bearer token, with expiry and revocation.
- `api_token` — workspace-scoped hashed `rdt1_*` bearer tokens with role, expiry, and revocation.
  Verification is strictly read-only.
- `workspace` — tenant boundary with unique slug, display name, base currency, and soft delete.
- `workspace_member` — `(workspace_id, user_id)` membership and `WorkspaceRole`.

### Connect and credentials (2)

- `connect_token` — one-time provider connect handoff tokens (`new` or `update` mode).
- `provider_credential` — encrypted provider secrets keyed by
  `(workspace_id, provider, external_item_id)`, with `key_version` and `revoked_at`. Never
  exposed through query or MCP surfaces.

### Raw mirror and sync (5)

- `raw_item` — one row per connection/provider item: institution, status JSON, sync cursor,
  dirty flag, lease timestamp, cursor/error state, and raw JSON.
- `raw_account` — normalized account records keyed by `(workspace_id, provider,
  external_account_id)`, with balances and raw JSON. `current_balance` is a signed minor-unit
  integer: negative for liabilities (`credit`/`loan`) and positive for asset accounts;
  `available_balance` and `credit_limit` are positive magnitudes.
- `raw_balance_snapshot` — change-only time-series balance captures per account.
- `source_transaction` — the existing bank-sync mirror table (renamed from
  `raw_transaction`), with normalized transactions keyed by `(workspace_id, provider,
  external_tx_id)`. `amount` is normalized `+inflow / -outflow` (the native Plaid sign is
  preserved in `raw_json`), with typed status JSON (pending/posted/superseded/removed).
- `sync_run` — audit record for each connection sync: trigger, status, counts, cursor range,
  error, and timestamps.

### Double-entry ledger (4)

- `account` — unified chart of accounts with kind `asset | liability | income | expense |
  equity`, optional `raw_account_id`, optional `system_kind`, `closed`, and `deleted_at`
  (soft-deleted when referenced by postings/change history, hard-deleted when unused).
  Categories also keep `closed`.
- `change` — insert-only per-transaction event log enforced by SQLite triggers, recording
  `transaction_id`, `batch_id`, `batch_source`, and `op_json`.
- `"transaction"` — rebuildable header projection with `id`, optional
  `source_transaction_id`, `date`, `payee`, `notes`, `pending`, and `voided`; there
  is no `refund_of` column and no `source_txn` table.
- `posting` — rebuildable balanced postings with `id`, `transaction_id`, `account_id`,
  `amount`, `status`, `date`, `pending`, `primary` (boolean `0 | 1`, partial unique
  index `WHERE "primary" = 1`), and optional `transfer_id`. There is no `line_no`;
  `id` and `account_id` are never `NULL`; and `SUM(amount) == 0` per transaction.

Each workspace has four system accounts: `Uncategorized`, `Transfers in transit`,
`Opening balances`, and `Reconciliation differences`.

The legacy eight-table overlay/rule/materialized layer and the OAuth/device/invite tables are
dropped. There are no v1 `schema.blood`, `query.blood`, `plaid_sync.blood`, `auth.blood`,
`workspaces.blood`, or `workspace.blood` modules; the v2 modules are the only implementation.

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
- `http.Client` — outbound HTTP for Plaid. Production wires `PlaidClientLive` over
  `http.ClientFetch`; tests use `PlaidClientStub`.
- `std.sys.Clock` — timestamps, expiry checks, and UUIDv7 time bits.
- `std.sys.Random` — UUIDv7 entropy, opaque tokens, and encryption IVs.
- `PlaidWebhookCache` — shared in-memory JWK cache (`PlaidWebhookCacheLive`) used by
  `verify_plaid_webhook_cached`; verification occurs before parsing webhook JSON.
- `std.sys.Fs` — only the SQLite layer/root needs filesystem authority.

Crypto and encoding helpers (`src/crypto.blood`: SHA-256, AES-256-GCM secret envelopes,
`CryptoKeys` key rotation) are pure apart from `std.sys.Random` for IVs.

## Modules

- `src/types.blood` — shared `WorkspaceRole`, `SyncTrigger`, `SyncRunStatus`, `ConnectMode`,
  `AppError`, and prefixed UUIDv7 `new_id`.
- `src/domain.blood` — typed provider-neutral domain core and normalized sync records.
- `src/schema_v2.blood` — 16-table idempotent SQLite DDL (`init_schema_v2`).
- `src/crypto.blood` — hashing, AES-256-GCM sealing/opening, and versioned `CryptoKeys`.
- `src/auth_v2.blood` — users, sessions, read-only API token verification, workspaces,
  members, and RBAC.
- `src/plaid_client.blood` / `src/provider_plaid.blood` — typed Plaid HTTP client and the
  provider boundary: typed connect start/finish, normalized sync pull, and disconnect.
- `src/plaid_webhook.blood` — ES256 Plaid webhook verification and shared JWK cache service.
- `src/sync.blood` — pure sync planner, connection handoff/save, linear `SyncLease` lifecycle
  (`acquire_sync_lease`, `commit_sync`, `fail_sync`, `v2_disconnect_connection`), webhook/cron
  dirty helpers, `run_sync`, and `drain_dirty_connections`.
- `src/queries.blood` — typed v2 read queries for connections, sync runs, raw mirror
  accounts/balances/transactions, and ledger views.
- `src/http_api.blood` — v2 HTTP routes, bearer/cookie auth, workspace RBAC, Plaid webhook
  intake (which only marks dirty/reauth and never syncs inline), and JSON views.
- `src/mcp.blood` — MCP JSON-RPC over `POST /mcp` exposing 23 clean, unprefixed tools
  (no `ledger_` prefix, no raw mirror reads): sync (5), accounts (4), categories (4),
  transactions (6), and transfers/undo/reports (4).
- `src/main.blood` — native entrypoint wiring `SqlitePool`, `ClientFetch`, `PlaidClientLive`,
  `PlaidWebhookCacheLive`, schema init, and `http.serve_service`.

## HTTP surface

- `GET /health` — `{"ok":true,"service":"radiant-blood"}`.
- `POST /webhooks/plaid` — verified with the cached JWK service, updates reauth/dirty state,
  returns `200 {"ok":true}` immediately (no inline sync).
- `GET/POST /api/v1/workspaces`, `GET /api/v1/workspaces/{ws}/members`,
  `GET/POST /api/v1/workspaces/{ws}/tokens`, `DELETE /api/v1/workspaces/{ws}/tokens/{id}`.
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
  `/transactions/{id}/journal`, `/transfers/link`, `/batches/{batch_id}/undo`,
  `/balances/summary`, and `/spending`. `DELETE /accounts/{id}` and
  `DELETE /categories/{id}` accept optional `?reassign_to=<id>` (defaulting to
  `Uncategorized`) and refuse system accounts and reconciled postings.
  `POST /transactions/batch` applies an atomic multi-transaction patch under one undoable
  `batch_id`. Transaction endpoints accept optional `?include=postings`.
  `GET /transactions` (and MCP `transactions_list`) accepts `?expand_splits=true`
  (default `false`) to expand split transactions into one flat row per matching non-primary
  posting, setting `split_id` on expanded split slices and `splits: null`.
- Raw mirror reads under `/api/v1/workspaces/{ws}/raw/`: `GET /raw/accounts`,
  `GET /raw/balances/summary`, `GET /raw/balances/history`, `GET /raw/transactions`,
  and `GET /raw/transactions/{tx_id}`.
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

## Package wiring

Blood 0.0.13 resolves first-party packages as workspace members. The repository vendors the
non-test sources of the needed Blood v0.0.13 packages under `pkg/` and `workspace.blood` lists
`[".", "pkg/*"]`; `package.blood` names them as workspace deps (no network fetch, no
`BLOOD_PKG_ALLOW_LOCAL`, and no `package.lock` needed). `bsqlite` is granted `allow_ffi: true`
on its direct edge; `sql_sqlite` depends on `sql` and `bsqlite`, `http` depends on `schedule`,
`tls`, `tlsio`, and `verify`, and `verify` depends on `diff`. The vendored packages are
`bsqlite`, `diff`, `http`, `schedule`, `sql`, `sql_sqlite`, `tls`, `tlsio`, and `verify`.
