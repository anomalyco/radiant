# sql_sqlite

SQLite adapter implementing `sql.Db` over `pkg/bsqlite` (`namespace sql_sqlite`). The package holds no FFI bindings of its own and keeps `pkg/sql` free of storage dependencies.

## Layers

- `SqliteDb(path: str)` — single-writer file-backed connection with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA foreign_keys = ON`, and `busy_timeout = 5000` ms.
- `SqlitePool(path: str, readers: u64)` — single writer plus `readers` read-only WAL connections (`Database.open`). Falls back automatically to the writer when `readers == 0`, outside Linux/macOS, when WAL mode is unavailable, or when the database file cannot yet be opened as a reader.
- `SqlitePoolWith(path: str, readers: u64, busy_timeout_ms: u64)` — same as `SqlitePool` with an explicit busy timeout.
- `MemoryDb` / `MemoryDbWith(busy_timeout_ms: u64)` — fresh private in-memory writer with `PRAGMA foreign_keys = ON`.
- `Fresh` / `FreshWith(migrations: [sql.Migration])` — isolated in-memory test layer (pair with `std.sys.MemFs`, no temp dir required); `FreshWith` applies `migrations` via `sql.migrate` before entering the scope.

Every layer provides both `sql.Db` and the SQLite-specific peer service `Sqlite` (`begin_immediate`, `pragma_i64`, `pragma_str`, `pragma_exec`, `last_insert_rowid`, `changes`, `wal_checkpoint`, `wal_checkpoint_mode`), maintains a bounded per-connection LRU prepared-statement cache (`DEFAULT_STMT_CACHE_CAP = 64`, keyed by `(stmt_id, sql)`, bypassed on `stmt_id == 0` or `PrepareMode.None`), and drains/closes all cached statements and open connections on `provide` exit (rolling back any uncommitted active transaction best-effort).

## Usage

```blood
@derive(sql.Row)
pub struct Item {
    pub id: i64,
    pub name: str,
}

provide { sql_sqlite.MemoryDb } {
    sql.exec_script("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)")?
    let created = sql.returning_one<Item>(
        "INSERT INTO items(name) VALUES(?) RETURNING id, name",
        [sql.text("alpha")],
    )?
    let found = sql.query_one<Item>(
        "SELECT id, name FROM items WHERE id = ?",
        [sql.int(created.id)],
    )?
    assert found.name == "alpha"
}
```

## Transactions and Pooling

- `Db.begin` checks out the sole writer from a capacity-1 `std.sync.Channel<bsqlite.Database>` with a bounded wait (`busy_timeout_ms`), failing with `SqlError.Busy` instead of deadlocking when the writer is held.
- Transaction IDs are monotonic and non-zero (`1..=u64.MAX`) and never reused; once exhausted, `Db.begin` fails with `SqlError.Transaction`.
- Nested transactions inside an active `sql.tx` or `sql.tx_write` **must** use `provide { sql.InTx(tx.id()) }` (savepoints), not a second `Db.begin` or top-level `sql.exec`.
- `TxMode.Deferred` and `TxMode.ReadOnly` run `BEGIN DEFERRED`; `TxMode.Immediate` runs `BEGIN IMMEDIATE`; `TxMode.Exclusive` runs `BEGIN EXCLUSIVE`.
- On `SqlitePool`, top-level `Db.query` reads from the reader pool when available; use `Db.exec`, `Db.returning`, or `sql.tx` for writes and read-your-writes inside a transaction.
- If `Db.commit` fails while the SQLite transaction remains open, the transaction stays registered so the caller's `Db.rollback` can clean it up. If `tx_*` ends the SQLite transaction (e.g. `INSERT OR ROLLBACK` or explicit `COMMIT`/`ROLLBACK`), the `tx_id` is retired immediately and the writer is returned so later calls fail with `SqlError.Transaction` instead of autocommitting.
- Poisoning is detected directly from `bsqlite.Database.is_poisoned()` (so non-poisoning faults such as `ResourceLimit` keep the connection and in-memory data intact). A poisoned file-backed connection is closed and replaced with a fresh handle; if replacement fails (or on an in-memory database), the pool fails closed with `SqlError.Transaction`.
- Only writers configure `journal_mode`, `synchronous`, and `foreign_keys`; read-only WAL readers only apply `busy_timeout_ms` (clamped to `0..2^31-1` ms for SQLite, saturated in nanoseconds for pool checkout). Cancellation is cooperative via `busy_timeout_ms` rather than preempting an in-flight statement.
- Non-transaction `query`, `exec`, `exec_script`, and `returning` calls that leave an uncommitted transaction open are rolled back before returning the connection and fail with `SqlError.Transaction`.

## Conversions and Errors

- `Db.query`, `Db.returning`, `Db.tx_query`, and `Db.tx_returning` step `bsqlite.Statement` directly into `sql.Rows` without an intermediate `bsqlite.RowSet`, cancelling any pending draining `RETURNING` write boundary via `Statement.cancel` on failure (such as a mid-drain UTF-8 `Decode` error).
- `sql.Val.Bool` binds as `1` / `0` (`INTEGER`); SQLite `TEXT` is validated as UTF-8 on read (failing `SqlError.Decode` on invalid UTF-8).
- `Db.dialect()` returns `sql.Dialect.Sqlite`.
