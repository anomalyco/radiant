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

## 5. Multi-currency ledger & FX
- **Status:** Deferred.
- **What's kept now:** v1 is single-currency per workspace (`workspace.currency`). Source rows whose currency differs from `workspace.currency` remain preserved in `source_account` and `source_transaction` and are skipped by the ledger bridge (`sync_source_to_ledger`).

## 6. Bulk manual transaction import
- **Status:** Deferred.
- **What it covers:** `POST /transactions/import` (e.g. CSV or batch of manual transactions sharing one `batch_id`). Single-transaction `POST /transactions` with required per-account `external_id` is live.
