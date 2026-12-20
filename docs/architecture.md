# radiant-blood architecture

`radiant-blood` is a Blood 0.0.13 rewrite of Radiant's bank-sync, auth/OAuth, workspaces, and
lossless raw Plaid mirror. It intentionally drops Radiant's eight-table overlay, rule, and
materialized-effective layer. The database is SQLite; all application code talks to it through
`sql.Db`, never to `pkg/bsqlite` directly.

## Database: 18 kept tables

### Auth/OAuth (8)

- `user` — external identity keyed by `(issuer, external_sub)`, plus profile and disabled state.
- `session` — browser sessions keyed by hashed bearer token, with expiry and revocation.
- `oauth_client` — registered OAuth/MCP clients and their JSON redirect URI list.
- `oauth_flow` — in-flight browser, MCP OAuth, and device flows (PKCE, state, bindings, expiry).
- `oauth_code` — one-time authorization codes keyed by `code_hash`.
- `oauth_grant` — issued access/refresh token hashes, rotation history, and revocation.
- `device_code` — device authorization codes, user codes, polling state, and approval state.
- `api_token` — workspace-scoped hashed bearer tokens with role, expiry, and revocation.

### Workspaces (3)

- `workspace` — tenant boundary with unique slug, display name, and base currency.
- `workspace_member` — `(workspace_id, user_id)` membership and `WorkspaceRole`.
- `workspace_invite` — email invitations keyed by `(workspace_id, id)` with hashed token.

### Credentials and Handoff (2)

- `plaid_credential` — encrypted Plaid access tokens keyed by `(workspace_id, item_id)`, with
  unique `item_id` and `key_version`. Never exposed through query or MCP surfaces.
- `connect_token` — one-time Plaid Link handoff tokens for `new` or `update` mode.

### Raw Mirror and Sync (5)

- `raw_item` — one row per Plaid item, cursor, health/error status, consent expiry, and raw JSON.
- `raw_account` — lossless account records, Plaid IDs, balances, and raw JSON.
- `raw_balance_snapshot` — time-series balance captures per account.
- `raw_transaction` — lossless Plaid transactions (native sign preserved in
  `raw_amount_cents`), pending/superseded links, categories, and raw JSON.
- `sync_run` — audit record for each item sync: trigger, status, counts, cursor range, error.

Unique and secondary indexes mirror Radiant's names (`uq_user_issuer_sub`, `uq_workspace_slug`,
`uq_raw_tx_plaid`, and the `idx_*` indexes) so identity, workspace, and Plaid upserts stay
constraint-checked. `src/schema.blood` owns the idempotent `CREATE TABLE/INDEX IF NOT EXISTS`
DDL; `schema_tests.blood` asserts the exact table/index set and unique constraints.

## Why the 8 overlay/rule/materialized tables were dropped

Radiant kept eight additional tables for application-side mutation and derived views:
`overlay_batch`, `tx_overlay`, `tx_split`, `account_overlay`, `manual_transaction`, `rule`,
`rule_application`, and `effective_transaction`.

`radiant-blood` is a lossless mirror, not a ledger editor. Source rows are immutable facts keyed
by Plaid workspace and Plaid IDs; there is no overlay/undo command log, no user-defined rule
engine, no manual-transaction source, and no materialized effective projection that can drift or
need rebuilding. Removing them removes batch sequencing, rule ordering/application bookkeeping,
sign/tag provenance, and effective-layer index maintenance from the sync hot path. All eight
names are explicitly absent from `init_schema()` and tested as such.

## Effect boundaries

Business logic depends only on injected services declared in `needs { ... }`:

- `sql.Db` — the sole database seam. Production roots provide `sql_sqlite.SqliteDb` or
  `sql_sqlite.SqlitePool`; tests provide `sql_sqlite.MemoryDb` (or `Fresh`) with
  `std.sys.MemFs`. Logic uses parameterized `sql.*` helpers and `sql.tx`/`sql.tx_write`.
- `http.Client` — outbound HTTP for Plaid and OAuth discovery/upstream calls. Tests use the
  package's client stubs; the production root wires the live HTTP/TLS layer.
- `std.sys.Clock` — timestamps, expiry checks, and UUIDv7 time bits. Never read wall time
  directly in logic; tests supply a fixed or test clock.
- `std.sys.Random` — UUIDv7 entropy, opaque tokens, PKCE/state nonces, and noise. Never call
  host randomness directly in logic; tests supply deterministic randomness.
- `std.sys.Fs` — only the SQLite layer/root needs filesystem authority for file-backed
  databases; in-memory tests use `std.sys.MemFs`.

Crypto and encoding helpers (`std.crypto`, `std.hash`, `std.enc`) are pure and have no host
authority. Binaries and tests wire services with `provide { ... }`; inner modules stay pure.

## Module map (Chunks 1-5)

- **Chunk 1 (foundation)** — `src/types.blood` (domain enums, `AppError`, prefixed IDs),
  `src/schema.blood` (18-table SQLite DDL + `init_schema`), `src/main.blood` (minimal
  entrypoint), `src/schema_tests.blood`, `package.blood`, `workspace.blood`, vendored
  `pkg/*` workspace members.
- **Chunk 2 (crypto, auth, workspaces)** — pure crypto/sealing helpers, session and token
  issuance, OAuth/OIDC flow handling, device codes, and workspace/member/invite operations.
- **Chunk 3 (Plaid client and webhook)** — typed Plaid HTTP client behind `http.Client`,
  credential encryption/storage, link token/connect-token handoff, and webhook verification.
- **Chunk 4 (Plaid sync and queries)** — item/account/transaction/balance upserts against the
  raw mirror, cursor-driven sync runs, removal/pending reconciliation, and read/query helpers.
- **Chunk 5 (HTTP and MCP server)** — HTTP router/auth middleware, workspace-scoped APIs, and
  MCP tool exposure with strict separation from `plaid_credential` access tokens.

## Package wiring

Blood 0.0.13 resolves first-party packages as workspace members. The repository vendors the
non-test sources of the needed Blood v0.0.13 packages under `pkg/` and `workspace.blood` lists
`[".", "pkg/*"]`; `package.blood` names them as workspace deps (no network fetch, no
`BLOOD_PKG_ALLOW_LOCAL`, and no `package.lock` needed). `bsqlite` is granted `allow_ffi: true`
on its direct edge; `sql_sqlite` depends on `sql` and `bsqlite`, `http` depends on `schedule`,
`tls`, `tlsio`, and `verify`, and `verify` depends on `diff`. The vendored packages are
`bsqlite`, `diff`, `http`, `schedule`, `sql`, `sql_sqlite`, `tls`, `tlsio`, and `verify`.
