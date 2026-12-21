# radiant-blood architecture

`radiant-blood` is a Blood 0.0.13, provider-neutral bank-sync server. It is a lossless raw
mirror of provider data (Plaid today) with slim sessions, read-only workspace API tokens,
RBAC, encrypted provider credentials, an atomic lease-based sync engine, typed read queries,
and thin HTTP/MCP surfaces. The database is SQLite; all application code talks to it through
`sql.Db`, never to `pkg/bsqlite` directly.

Deferred work (downstream incremental feeds, additional providers, production SQL adapter,
and richer OAuth/invites) lives in [docs/deferred.md](deferred.md).

## Database: 12 provider-neutral tables

All schema creation lives in `src/schema_v2.blood` (`init_schema_v2()`), which is idempotent
and creates exactly these 12 tables and their indexes:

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
- `raw_transaction` — normalized transactions keyed by `(workspace_id, provider,
  external_tx_id)`. `amount` is normalized `+inflow / -outflow` (the native Plaid sign is
  preserved in `raw_json`), with typed status JSON (pending/posted/superseded/removed).
- `sync_run` — audit record for each connection sync: trigger, status, counts, cursor range,
  error, and timestamps.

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
- `src/schema_v2.blood` — 12-table idempotent SQLite DDL (`init_schema_v2`).
- `src/crypto.blood` — hashing, AES-256-GCM sealing/opening, and versioned `CryptoKeys`.
- `src/auth_v2.blood` — users, sessions, read-only API token verification, workspaces,
  members, and RBAC.
- `src/plaid_client.blood` / `src/provider_plaid.blood` — typed Plaid HTTP client and the
  provider boundary: typed connect start/finish, normalized sync pull, and disconnect.
- `src/plaid_webhook.blood` — ES256 Plaid webhook verification and shared JWK cache service.
- `src/sync.blood` — pure sync planner, connection handoff/save, linear `SyncLease` lifecycle
  (`acquire_sync_lease`, `commit_sync`, `fail_sync`, `v2_disconnect_connection`), webhook/cron
  dirty helpers, `run_sync`, and `drain_dirty_connections`.
- `src/queries.blood` — typed v2 read queries for connections, sync runs, accounts, balances
  summary/history, transactions, and transaction get.
- `src/http_api.blood` — v2 HTTP routes, bearer/cookie auth, workspace RBAC, Plaid webhook
  intake (which only marks dirty/reauth and never syncs inline), and JSON views.
- `src/mcp.blood` — MCP JSON-RPC over `POST /mcp` exposing 9 provider-neutral tools:
  `workspaces_list`, `connections_list`, `connection_create_handoff`, `connection_sync`,
  `sync_runs_list`, `accounts_list`, `balances_summary`, `transactions_list`,
  `transaction_get`.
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
- Raw reads: `GET /api/v1/workspaces/{ws}/accounts`,
  `GET /api/v1/workspaces/{ws}/balances/summary`,
  `GET /api/v1/workspaces/{ws}/balances/history`,
  `GET /api/v1/workspaces/{ws}/transactions`,
  `GET /api/v1/workspaces/{ws}/transactions/{tx_id}`.
- `POST /mcp`.

## Package wiring

Blood 0.0.13 resolves first-party packages as workspace members. The repository vendors the
non-test sources of the needed Blood v0.0.13 packages under `pkg/` and `workspace.blood` lists
`[".", "pkg/*"]`; `package.blood` names them as workspace deps (no network fetch, no
`BLOOD_PKG_ALLOW_LOCAL`, and no `package.lock` needed). `bsqlite` is granted `allow_ffi: true`
on its direct edge; `sql_sqlite` depends on `sql` and `bsqlite`, `http` depends on `schedule`,
`tls`, `tlsio`, and `verify`, and `verify` depends on `diff`. The vendored packages are
`bsqlite`, `diff`, `http`, `schedule`, `sql`, `sql_sqlite`, `tls`, `tlsio`, and `verify`.
