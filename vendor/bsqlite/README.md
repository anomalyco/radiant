# bsqlite

A pure Blood SQLite 3 file engine. It reads real databases and their uncheckpointed WAL
frames, executes SQL scripts and edits SQLite-format B-trees page by page, publishing through
rollback journals or WAL transactions. The package has no `unsafe` code and no `.copy()`; the
ownership checker proves the whole package graph.
See [file access and limits](#file-access-and-limits) before sharing a file with SQLite.

```sh
blood build bsqlitecli.main -o /tmp/bsqlite
/tmp/bsqlite [--header] [--plan] path/to/file.db ["SQL script"]
/tmp/bsqlite --plan edge.db "SELECT id, name FROM items WHERE name = 'alpha' ORDER BY id"
# plan: secondary index equality probe
```

On Windows (PowerShell), build to a local path and pass the SQL script as the second argument:

```powershell
blood build bsqlitecli.main -o bsqlite.exe
.\bsqlite.exe example.db "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items(name) VALUES('pear'),('apple'); SELECT id, name FROM items ORDER BY id;"
```

`--header` prints column names before the first data row of each nonempty result; `--plan` reports the chosen access path on
stderr so stdout stays byte-comparable with `sqlite3`.

## Library API

A workspace dependency checking the entire library (including its export roots)
uses `Dep { name: "bsqlite", caps: [.Clock, .Fs], allow_ffi: true }`, as in the CLI.
Ordinary Blood callers use the typed API, not the foreign entry points.

`Database` owns one validated pager snapshot and parsed catalog, and supports typed `?` /
`?NNN` parameter binding without interpolating values into SQL text:

```blood
let db: bsqlite.Database = bsqlite.Database.open("/path/to/app.db")?
defer bsqlite.Database.close(move db)

let params: Vec<bsqlite.OwnedVal> = [bsqlite.OwnedVal.Int(42)]
let rows: bsqlite.RowSet = db.query_params("SELECT id, name FROM items WHERE id = ?", params.view_of())?
let done: bsqlite.Outcome = db.stream_params("SELECT body FROM docs WHERE id = ?1", params.view_of(), false, 1)?
```

For higher-level typed SQL (interpolated `sql"..."` queries, `@derive(sql.Row)`, pooled WAL readers, and LRU prepared-statement caching), see [`pkg/sql`](../sql/README.md) and [`pkg/sql/sqlite`](../sql/sqlite/README.md) (`sql.sqlite.Open` / `sql.sqlite.Memory`).

Use `Database.open_rw(path)` (defaults scratch to the database parent directory) or `Database.open_writer(path, scratch)` (explicit scratch directory) for a writer connection. A rollback-mode
database keeps an exclusive lease for the connection's lifetime. On Linux and macOS,
a WAL writer shares the database with other connections and takes the WAL write
lock for each write transaction. On Windows it keeps the exclusive main lock until
close in both modes. `busy_timeout_ms` applies to lock waits. An empty scratch
path selects the parent directory. A new database stays virtual until
publication. An existing file must pass writer admission; the open connection carries
that proof through successful commits, never into a new open.

For large, caller-vouched local databases, `Database.open_rw_trusted(path)` / `Database.open_writer_trusted(path, scratch)`
are explicit opt-ins that validates paths and scratch (rejecting embedded NUL bytes),
file lease, header, page size, format versions (rejecting `largest_root != 0`,
`incremental != 0`, and `write_version != read_version`), and the catalog/schema while
skipping the full-database B-tree and freelist admission walk. It trusts secondary
indexes to stay consistent with their tables, enabling index-only `COUNT(*)` (for
`query`, `stream`, and `exec`) and DML/FK secondary-index seeks. It is strictly for
caller-vouched local databases — never untrusted or attacker-controlled files.
`PRAGMA integrity_check` checks live B-trees and secondary index contents, not full
freelist or page ownership (`prove_free`); use standard `Database.open_writer` (full
writer admission) when full freelist and page-ownership verification is required.

```blood
let db = bsqlite.Database.open_writer("/path/to/app.db", "")?
defer bsqlite.Database.close(move db)
let _ = db.exec("BEGIN; CREATE TABLE IF NOT EXISTS events(n INT)")?
let _ = db.exec("INSERT INTO events VALUES(1)")?
let pending = db.query("SELECT count(*) FROM events")?
let _ = db.exec("COMMIT")?
```

`exec` discards output, returns the final statement's `Outcome` and stops at the
first error. Unlike the CLI it does **not** roll back at end of input. A constraint
failure with ABORT semantics undoes the statement, not earlier statements in the
transaction. `query` and the other reads see those earlier edits. Close rolls back
uncommitted work. After a failed publish, close the connection and reopen to
establish the durable state; do not assume the commit is absent. A rollback-mode
writer excludes **all** other users while open. On a WAL database, connections
share the main file and `-shm` index: between statements an idle connection holds
only the shared presence/index lock, readers hold a read-mark slot only for the
statement or transaction, and writers hold the write lock only for the transaction.
`Database.open` always stays a reader and never escalates to write.

Query and schema hash tables use keyed SipHash-1-3 / `std.SecureMap`. Call the `*_with_key(..., key: std.crypto.SipKey)` constructors (e.g. `Database.open_with_key`, `Database.open_rw_with_key`, `Database.open_memory_rw_with_key`) with a secret key drawn from `std.sys.Random` when querying untrusted data; the default `open*` constructors currently retain the all-zero key until their capability flip lands.

### Reusing a statement

`prepare` takes one statement (optional final semicolon and comments). It
binds names but does not start execution. SELECT, VALUES, INSERT (including
INSERT SELECT), UPDATE, DELETE, CREATE/DROP, transaction controls and the
connection pragmas below use the same session as `exec`. On a reader, preparing
DML or DDL fails with `Transaction`.
For example, given `mut db: bsqlite.Database` and a statement prepared on it
with `SELECT id, name FROM items WHERE id >= ? ORDER BY id LIMIT ?2`:

```blood
let result = try {
    st.bind(2, .Int(10))?
    for start in [1i64, 51i64] {
        st.bind(1, .Int(start))?
        while st.step(mut db)? is .Row {
            let name = st.column(1)?
            // Inspect name here. Clone only to keep it beyond this row.
        }
        st.reset(mut db)?
    }
}
let end = bsqlite.Statement.finish(move st, mut db)
```

Handle **both** `result` and `end`. Finish consumes the linear statement even on
`Failed(e)`. `Closed` indicates success. `WrongOwner(st)` hands the live statement
back for cleanup on the right database. Closing the parent first abandons work;
consume orphans with `Statement.release_closed(move st)` (returns `Some(st)` if
still live). A second open, even on the same path, cannot operate on them.

- One-based `?NNN` slots (1–32,766); `?` takes the next index above the maximum
  so far. `parameter_count` includes holes. Bind owns the bytes, including embedded
  NUL. Unbound slots and NaN read as NULL. `reset` **keeps** values, `clear_bindings`
  restores NULLs. Bind and clear only before the first step or after reset. The old
  `query_params` and `stream_params` still require exactly the highest slot count.
- Zero-based `column_name` and `column_count` are available even if the result
  will be empty. `column` returns a view of an `OwnedVal` only on `Row`. No view
  survives the next mutation of the statement. Layout changes rebind on next use.
- Ordinary physical scans resume a cursor; joins, derived inputs and blocking
  plans such as sorts use the bounded query machinery. Stepped values must fit
  the 64 MiB record budget; use `stream` for larger bare fields.
- Many idle statements can coexist. While one yields rows, other executions,
  preparation and database calls report `Busy` without taking over the cursor.
  Reset or finish a scan early to release it. `Done` and execution errors are
  sticky; reset reports the last error once and makes the statement ready again
  **unless** the pager is poisoned. In that case even idle siblings refuse
  binding and execution. Finish all statements and close; do not retry.

### Stepping writes

Prepare the transaction controls once too. For example, bind the key and step
`UPDATE items SET price=price+?2 WHERE id=?1 RETURNING price` until `Done`,
then reset before rebinding. Check `Done` even after a single row. Only
`RETURNING` emits rows for DML. A zero-row update returns `Done` directly.

- All changes and local constraint checks precede the first returned row. Typed
  results are spooled (64 KiB inline budget, one large record allowed, then
  private scratch); failed constraints never yield a partial result. A DML
  record must fit 64 MiB including its SQLite record header.
- A row is **not** a commit acknowledgment. `Done`, early `reset`, or `finish`
  completes the write once, even if rows remain. Check the completion error:
  a failed publish can leave an uncertain commit and a close-only database.
  Closing the parent instead abandons an unfinished write.
- Inside `BEGIN` or `SAVEPOINT`, completion affects only the statement. A
  recoverable constraint error discards its changes, not the transaction's
  earlier work. Use `COMMIT` or the outermost `RELEASE` for durability.

## Foreign callers

The same connection and statement engine is exported as ABI version 1. This
is **not** the SQLite C ABI. [Linked C11, Bun and Wasm clients](../../examples/bsqlite/)
show the build and a transaction. `blood build pkg/bsqlite --cdylib --emit-header
blood_sqlite.h -o libblood_sqlite.so` generates `blood_sqlite.h`. Include it for
the function declarations and `BSQLITE_*` open flags, column classes and status codes.

* Enter each native thread with `blood_thread_enter()` (zero on success),
  leave with `blood_thread_leave()` at retirement. Keep the originating image
  loaded until all handles and threads are finished. Check `bsqlite_abi_version()`
  for 1. Other `bsqlite_*` calls return **1** on success or **100** / **101**
  for ROW / DONE from step. Negative results are errors; **zero is a fatal
  runtime trap**. Immediately inspect `blood_last_trap_code()` and
  `blood_last_trap_msg()` on that thread. Do not retry an uncertain write.
* A non-integer rowid after coercion returns `BSQLITE_MISMATCH` (−20),
  including NULL on UPDATE. NULL on INSERT requests an automatic id.
  A duplicate key still returns `BSQLITE_CONSTRAINT` (−19).
* `open` takes a nonempty UTF-8 path without NUL, and exactly READONLY or
  WRITER. Use dedicated file ownership; do not mix with another engine on
  the same inode in the same process. A WRITER connection to a rollback-mode
  database retains the exclusive lease until close. WAL writers follow the
  platform-specific locking rules above. `exec` runs a script and discards rows.
  `prepare` takes a single UTF-8 statement without NUL. Bind slots start at **1**,
  columns at **0**.
  Column names and counts are available without stepping, values only on ROW.
  Reset keeps bindings; clear them explicitly to return all slots to NULL.
* Opaque `uint64_t` handles are neither pointers nor independent references.
  A database can have many idle children, one active execution. Calls take
  nonblocking, typed claims. BUSY means no entry: retry after contention ends,
  including close after finalizing all children. FILE_BUSY is a file-lock error.
  An entered finalize consumes the child **even on SQL or commit error**.
  Inspect `errmsg` on a valid handle (the database after finalize); sizing
  and filling do not clear its diagnostic. There is no global open diagnostic.
* Supply live disjoint buffers and naturally aligned non-null scalar pointers.
  Lengths are bytes, never including a terminator. Input bindings are copied.
  `(NULL,0)` binds **empty** TEXT/BLOB; use `bind_null` for NULL. NaN becomes
  NULL. `column_type` remains the original class after conversions. Numeric
  getters accept numeric prefixes; NULL converts to zero or empty bytes. Byte
  outputs report the full length through `needed` and copy only the prefix that
  fits. Size with `(NULL,0)` and fill without changing the row. Check the status
  before using any output. Discard even a partially written image on error.
* `open_image` imports a self-contained main image into a private memory
  volume. Empty input or `open(":memory:", WRITER)` creates an empty writer.
  `export_image` works only on an idle, committed volume. It projects the
  committed pages (including internal WAL frames) in page order without a
  checkpoint or an implicit commit. An unmaterialized volume exports zero
  bytes. Importing an image does not acquire a lease on the file it came from.
* Freestanding wasm32 has no external file access. Use one serialized owner
  per instance; discard it after a trap. Pointers and lengths are 32-bit;
  native Bun uses a 64-bit `size_t`. Use BigInt for handles and i64. Check
  allocated spans, alignment, bounds and nonaliasing. Decode little endian and
  reacquire memory views after **every** Wasm call, including allocation.
  This is a snapshot interface, not file-backed WAL or durable storage.

## Write scripts

A script runs on a single connection. Pass it as the second argument or on standard input.
Use the exact database name `:memory:` for a fresh private database. Statements in one
script share it, and the database disappears when the script ends. The same rule applies
to the `execute_script` functions. Large results can still use scratch space.

The `<<'SQL'` heredoc below is POSIX shell syntax; in PowerShell, pass the script as the second
argument (as in the Windows example above).

```sh
bsqlite example.db <<'SQL'
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
BEGIN IMMEDIATE;
CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT UNIQUE, qty INTEGER DEFAULT 1 CHECK(qty>0));
INSERT INTO items(name) VALUES('pear'),('apple') RETURNING id,name;
SAVEPOINT trial;
DELETE FROM items;
ROLLBACK TO trial;
RELEASE trial;
UPDATE items SET qty=qty+1 WHERE name='apple';
COMMIT;
PRAGMA wal_checkpoint(TRUNCATE);
SQL
```

**A SQL error leaves stdout empty for the entire script**, including headers, `RETURNING`
and the results of earlier queries. Each statement runs once. Only after the last one
succeeds does the CLI deliver TSV, keeping its snapshot pinned through delivery. Beyond
64 KiB it stages results in a private temporary file, unlinked before the first write.
Large outputs need scratch space. As with any pipe, a consumer can close during delivery.

Output and commits have different lifetimes. An error discards an open transaction;
earlier commits survive. An open transaction at end of input rolls back. A `RETURNING`
row inside a transaction describes the statement, not the eventual commit.

`bsqlite.execute_script(path, sql, header, fd)` returns the last statement's outcome.
Like `Database.stream`, it borrows the descriptor and stages up to `MAX_RETAINED` in
memory. `bsqlite.execute_script_in(path, sql, header, fd, scratch)` uses the given
scratch directory for larger results. `bsqlite.execute_script_stdio(path, sql, header,
scratch)` publishes through `std.sys.Stdio` instead (a hung-up reader fails `BrokenPipe`);
an answer under 64 KiB never touches `scratch`. Empty input succeeds without opening a
database.

- `BEGIN [DEFERRED | IMMEDIATE | EXCLUSIVE]`, `COMMIT` / `END`, `ROLLBACK`, `SAVEPOINT`,
  `RELEASE`, `ROLLBACK TO`. Rollback-mode writers take one exclusive lease on an
  existing database, as do Windows WAL writers. With a shared WAL index, `BEGIN IMMEDIATE`
  and `BEGIN EXCLUSIVE` wait for the WAL write lock before the first page edit;
  `BEGIN DEFERRED` pins a read snapshot and
  its first write returns `Busy` if another writer committed since. A missing database
  stays in memory until the first commit or `PRAGMA journal_mode=WAL`, which must claim
  the filename exclusively. Only a validated commit creates a WAL.
- `CREATE TABLE` (rowid or `WITHOUT ROWID`), integer rowid aliases, primary and unique keys,
  `NOT NULL`, literal defaults, `CHECK`, `CREATE [UNIQUE] INDEX` on columns, `DROP TABLE`
  and `DROP INDEX`. Key order honors ASC/DESC and BINARY, NOCASE or RTRIM.
  Unquoted `NULL` is not an index column, even on a table with a `"null"` column.
  Readers can still scan a rowid index on this expression without using it as a search key.
  Writers refuse expression indexes such as `lower(name)` as unsupported, not
  as evidence of a missing column or corrupt database.
- Column `REFERENCES` and table `FOREIGN KEY` declarations, including composite
  keys, actions, MATCH and deferral, are checked and retained even when the
  parent does not exist yet. `PRAGMA foreign_key_list(child)` describes the
  declared mappings. `PRAGMA foreign_key_check` (optionally scoped to one
  child) checks current rows against parent keys; a clustered child's rowid
  is NULL. These typed reports require a schema supported by the writer.
  Enable enforcement with `PRAGMA foreign_keys=ON` on **each connection**, outside
  transactions (default OFF; changing the setting inside one is a no-op).
  Immediate keys are checked at the end of the statement. For a deferred
  key the check happens at COMMIT, transaction-opening RELEASE, or completion
  of an autocommit statement (including reset or finalization of RETURNING).
  Check those results even if you already got rows. After a failed explicit
  commit you can repair and retry, or roll back. Old violations don't block
  unrelated writes. RESTRICT normally runs immediately even on deferred
  keys. CASCADE, SET NULL and SET DEFAULT make nested row changes in the
  same statement, with bounded scratch and a depth limit of 1,000. DROP TABLE
  performs the implicit parent deletions when enforcement is on. Dropping
  a reference with an outstanding violation can be refused.
- `CREATE TRIGGER` and `DROP TRIGGER` for BEFORE and AFTER table events
  and INSTEAD OF view events.
  `UPDATE OF` matches names mentioned in SET, not value differences. WHEN
  and body commands use typed `OLD` and `NEW`. Examples:

  ```sql
  CREATE TABLE items(id INTEGER PRIMARY KEY, qty INT);
  CREATE TABLE log(item INT, prior INT, current INT);
  CREATE TRIGGER count_change AFTER UPDATE OF qty ON items
  WHEN OLD.qty <> NEW.qty BEGIN
    INSERT INTO log VALUES(NEW.id, OLD.qty, NEW.qty);
  END;
  ```

  Body statements include SELECT, INSERT VALUES/SELECT, UPDATE and DELETE.
  `SELECT RAISE(...)` (optionally with WHERE or one CASE WHEN guard
  with a lazily evaluated scalar ELSE)
  supports IGNORE, FAIL, ABORT and ROLLBACK. FAIL can **keep earlier
  effects**, even though step and reset report an error. RETURNING omits
  nested edits and sees the top-level row before AFTER effects. Set
  `PRAGMA recursive_triggers=ON` to allow reentry and REPLACE victim
  DELETE triggers; foreign key actions run independently. Nested actions
  and programs share one bounded stack. Avoid rewriting the target of a
  BEFORE trigger: SQLite doesn't define the result. TEMP, qualified body
  write targets, parameters, subqueries, top-level WITH, UPSERT inside the
  body and body RETURNING are not supported. ALTER conservatively refuses
  schemas with triggers. Programs have a 128-command limit; individual
  commands and the text from WHEN to END have a 960-token limit.
- `CREATE VIEW [IF NOT EXISTS] name [(column,...)] AS SELECT ...` and
  `DROP VIEW [IF EXISTS] name`. Views keep their SQL in rootless catalog rows.
  For example, `CREATE VIEW pending AS SELECT i FROM later` can precede the
  creation of `later`. Syntax (including nested statements) is checked when
  stored; names and functions must resolve when read. A caller's `WITH` can't
  shadow a stored source. No parameters, TEMP views, cross-schema references,
  or cycles on use. The stored grammar is a subset of SQLite's (at most
  8,192 body tokens and 128 fragments, depth 16).
- Write to a view through a matching `INSTEAD OF` trigger. UPDATE and DELETE
  freeze matching images once, before callbacks can change the underlying
  tables. There is no implicit rowid or UPSERT on a view. INSERT supplies
  values as given and NULL for omitted fields; UPDATE applies the view
  columns' affinities. RETURNING reports the requested row, not the effects
  of body statements. Without a matching trigger the write is refused even
  with RETURNING.

  ```sql
  CREATE VIEW stock AS SELECT id, qty FROM items;
  CREATE TRIGGER adjust INSTEAD OF UPDATE OF qty ON stock BEGIN
    UPDATE items SET qty=NEW.qty WHERE id=OLD.id;
  END;
  UPDATE stock SET qty=qty+1 WHERE id=42 RETURNING id,qty;
  ```
- `ALTER TABLE` with `ADD [COLUMN]` or `DROP [COLUMN]` for non-key columns,
  `ADD [CONSTRAINT name] CHECK (...)`, `DROP CONSTRAINT name` for supported
  CHECK/NOT NULL rules, and `ALTER [COLUMN] name SET NOT NULL` or `DROP NOT NULL`.
  For example, `ALTER TABLE items ADD qty INTEGER NOT NULL DEFAULT 0` uses
  the default on old short records, not an UPDATE of every row. Use literal
  defaults and the default ABORT conflict action. New constraints validate
  existing data. DROP COLUMN checks dependent definitions and rewrites the
  records in primary order, retaining keys and secondary trees.
- `ALTER TABLE t RENAME [COLUMN] old TO new` and `ALTER TABLE t RENAME TO n`
  update the table, its automatic and explicit indexes and bound uses in
  CHECKs and views together. For example, a local alias or CTE named `t` is
  not a reference to the table `t`. Original SQL, including comments, is
  retained around the edited tokens. Unresolved or ambiguous dependents,
  changes to USING columns, empty destination names and views outside the
  executable subset can prevent a rename.
- `INSERT` from `VALUES`, `DEFAULT VALUES` or `SELECT`, `UPDATE ... SET`,
  `DELETE FROM`, optional `WHERE` and `RETURNING`. INSERT and UPDATE take
  `OR ABORT`, `OR FAIL`, `OR ROLLBACK`, `OR IGNORE` and `OR REPLACE`.
  An explicit outer policy overrides the one in trigger DML. UPDATE fixes
  the target keys before writing and re-seeks each in turn. REPLACE can
  remove a later target or move a row to that key. A victim's DELETE
  effects run before the update; reintroducing a conflict on a processed
  key aborts rather than deleting another row on that key. A victim's
  foreign key actions can affect its own table, including the UPDATE
  target. With recursive triggers on, a matching DELETE trigger guards
  that position against nested writes during an index replacement.
  For ordinary NOT NULL, CHECK and key conflicts, FAIL keeps completed work
  (even in autocommit), ABORT discards the statement and ROLLBACK discards
  the transaction. None returns a partial set of RETURNING rows. Foreign key
  and type errors do not become ignorable under these policies. NOT NULL
  decisions precede the ordinary STRICT check. A matching BEFORE program
  requires a typed NEW row earlier, even before evaluating its WHEN clause.
  When the maximum rowid is already in use, automatic allocation tries up to 100 random positive
  candidates in the lower 62 bits. The regular expression
  evaluator implements predicates, checks, computed assignments and projections.
- `INSERT ... VALUES` and `INSERT ... SELECT` accept ordered `ON CONFLICT` arms.
  For example, `INSERT INTO items AS x(name,qty) VALUES('pear',2) ON CONFLICT(name)
  DO UPDATE SET qty=x.qty+excluded.qty WHERE excluded.qty>0 RETURNING id,qty`.
  Targets match rowids or full unique column keys (including composite clustered
  keys). A final untargeted arm handles remaining unique conflicts. `DO NOTHING`
  and false or NULL update predicates emit no row. Assignments read the old row
  and the proposed, defaulted row simultaneously; an update constraint error
  aborts the entire statement even under `OR IGNORE`. Put `WHERE true` after a
  source `FROM` to disambiguate the join grammar. Use prepared statements for
  parameters. `ON CONFLICT DO UPDATE` assignments and predicates have no
  subqueries or aggregates. Top-level UPDATE and DELETE support subqueries in
  SET and WHERE; WHERE eligibility is snapshotted before any row changes.
- `VACUUM MAIN` repacks and checkpoints. Bare `VACUUM` is unsupported.

### PRAGMAs and commit points

The snapshot reader handles `journal_mode`, `synchronous`, `wal_autocheckpoint`,
`page_size`, `page_count`, `freelist_count`, `schema_version`, `user_version`,
`application_id`, `encoding`, `foreign_keys`, `defer_foreign_keys`,
`foreign_key_check`, `foreign_key_list`, `recursive_triggers`, `cache_size`, `locking_mode`,
`fullfsync`, `temp_store` and `mmap_size`. Local synchronous and autocheckpoint changes and
requests for the current journal mode also work on a read-only main file. Use
`PRAGMA name=value` or `PRAGMA main.name(value)`. Unsupported requests fail explicitly.

- New and zero-byte databases start in DELETE with a virtual empty schema and
  `page_count = 0`. Set `page_size` before materializing the first page. Changes to
  `user_version` and `application_id` participate in transactions and savepoints.
- `PRAGMA cache_size=N` keeps N page buffers and `-N` keeps N KiB of them, from 10 to 32768
  pages. The default is 8 MiB for a reader and 16 MiB for a writer. A lower setting evicts at
  once; a private page spills to scratch first.
- `PRAGMA defer_foreign_keys=ON` defers checks (including RESTRICT) to the
  transaction boundary, not the actions themselves. Commit and rollback
  reset this override. As in SQLite 3.55, explicitly switching it **off**
  during a transaction can forget outstanding violations, including those
  of declared deferred keys. Use `foreign_key_check` to check all rows.
- `journal_mode=WAL` and `journal_mode=DELETE` persist outside transactions. Switching
  to DELETE drains the WAL first. Mode changes and DELETE commits sync a rollback
  journal's records, then its magic, then the directory, then the new main file.
  Removing the journal commits; the directory is synced again. Windows flushes file
  handles with `FlushFileBuffers` and has no directory sync here.
- A reader overlays a hot rollback journal without repairing the file. It validates
  page numbers and checksums across stock SQLite cache-spill segments or Blood's
  single complete preimage. A page listed in more than one segment restores from its
  last valid record, as SQLite's hot-journal playback writes every record in order. The next writer restores only journaled pages, so a
  second interruption can replay them again. Super-journal decisions are unsupported.
- WAL commits flush on every commit by default, including on macOS where Apple SQLite
  reports `synchronous=1` once the WAL is active. Explicit `FULL` and `EXTRA` wait for
  each commit. Explicit `NORMAL` defers the flush to checkpoint in WAL mode (and can
  lose recent commits on power failure) and in `DELETE` mode omits the pre-arm journal
  sync and post-unlink directory sync. `OFF` behaves like `NORMAL` in WAL mode
  (checkpoints still drain the log) and performs no syncs in `DELETE` mode.
  `fullfsync` defaults to `OFF` (`fdatasync` on Linux; `F_BARRIERFSYNC`, or `fsync` where
  that is unsupported, on macOS), matching SQLite; the next checkpoint still drains the
  log with `fsync` or `F_FULLFSYNC` before main changes. `ON` drains each WAL commit with
  `fsync` on Linux or `F_FULLFSYNC` on macOS.
  `wal_autocheckpoint` defaults to a truncating checkpoint
  at 1,000 frames; set it to zero for manual checkpoints.
- On Linux and macOS, `locking_mode=EXCLUSIVE` takes the exclusive WAL lease at once
  (SQLite waits for the next access). Later statements take no per-statement index locks, and
  no other connection reads or writes until `locking_mode=NORMAL` hands the shared lease
  back. A reader only records the mode.
- `temp_store` accepts `DEFAULT` and `FILE`; large sorts such as `CREATE INDEX` spill
  to an unlinked temporary file either way, so `MEMORY` fails as unsupported.
  `mmap_size` always answers 0, as SQLite does when built without memory mapping.
- `wal_checkpoint` defaults to `PASSIVE`: it tries the checkpoint lock without
  waiting, reclaims idle read marks, installs the frames no reader still pins and
  syncs main. `FULL`, `RESTART` and `TRUNCATE` wait for the checkpoint, write and
  read locks up to `busy_timeout_ms`, then hold them across backfill and publication;
  `RESTART` resets the shared header while preserving WAL bytes, and `TRUNCATE`
  also empties and syncs the WAL. `wal_autocheckpoint` runs only non-blocking
  `PASSIVE` checkpoints, so an open peer never stalls a commit.

### File access and limits

**On POSIX, a read-only batch can run while SQLite commits and checkpoints in WAL mode.**
The batch sees one snapshot per statement, or one pinned snapshot for the duration of an explicit read
transaction. An idle reader holds only the shared presence locks, not a read mark; long transactions
still delay checkpoint progress and WAL reuse, so close them promptly.

On Linux and Darwin, Blood uses nonblocking `fcntl` open-file-description locks.
A sibling close cannot drop
the main-file lock (512 bytes at `0x40000000`) or a pinned read mark. On a live `-shm`,
the reader joins SQLite's deadman lock (byte 128), excludes recovery, and checks both
48-byte headers. It prefers an exact `mxFrame` mark under a slot lock (bytes 124–127).
With all four slots occupied, a writable reader can share the newest older positive
mark. That limits checkpoint progress more strictly; it still reads through the
current `mxFrame`. A read-only index (where `-shm` cannot be opened writable to serialize DMS recovery) fails closed with `database is locked`. The reader
rechecks the header and mark under lock. A torn publication retries just this
sampling step, at most 16 attempts.
The reader samples `nBackfill` under the lock and rechecks the boundary
commit and newer frames through `mxFrame` (salts, checksum chain and commit size).
It ignores later appends. With `mxFrame = 0`, it locks byte 123 and reads only main.
Contention, an uninitialized live index, or disagreement between index and log can
return `database is locked`. Retry the whole batch.

**On Linux and macOS, Blood writers share the live index.** A WAL writer locks the
shared main range and joins the live `-shm` through byte 128, taking SQLite's WAL
write lock (byte 120) only for each write transaction. It publishes the frame map
and hash table in place, writes the header copy at offset 48 before the copy at
offset 0, and follows the same RESTART/TRUNCATE recovery and read-mark protocol as
readers. An exclusive rollback writer invalidates an idle index before publishing;
a live index is never modified outside those locks.

**A WAL lease that holds its `-wal` works through its descriptors, as SQLite does.**
A live pin or a `locking_mode=EXCLUSIVE` lease reads, writes and commits through its
open files even after the database is renamed or unlinked: its DMS and main locks keep
any SQLite peer from retiring the log or index. Opening, adopting a new `-wal`, a
reader without a live index, rollback (DELETE) mode, a journal-mode switch and the
handback of an exclusive lease check every name against its descriptor.

Windows uses `LockFileEx` on main. A writer keeps its exclusive lock when switching
to WAL and when reopening a WAL database, even across `PRAGMA locking_mode=NORMAL`.
It works directly with the WAL: when an idle `-shm` exists, an exclusive writer
pins its lock bytes (120 through 128) and invalidates both header copies before
writing or checkpointing, while still refusing shared WAL mode, a reader seeing
`-shm`, a live foreign `-shm`, or a `-shm` that is not a whole 32 KiB multiple (a
0-byte `-shm` is refused on write or checkpoint). A checked name and its descriptor
must agree on the full volume serial and all 128 file-ID bits. An unavailable ID,
symlink or mismatch cannot authorize a write.

An idle index is not authoritative. A standalone database and its corresponding `-wal`
can be read and extended without `-shm`. Without a live index, a zeroed or torn WAL
header means an empty log, as in SQLite's recovery; an unknown WAL version or a page
size that differs from main still fails. A POSIX reader refuses this fallback if another
main-file lock is visible. If an index appears mid-scan the reader discards the
batch before publication. Keep the WAL with main until a successful
checkpoint. Use a private directory: newly created files use the filesystem service's
default mode and the process umask.

The writer edits pages in place. Each statement walks the B-tree through a bounded page pool,
changes one node and rebalances only the pages that node touches. Changed pages stay private until
commit and spill to scratch storage when the pool is full, so a write never materializes the whole
database. WAL commits append only changed pages, with page 1 last as the commit frame. DELETE
commits journal each overwritten page before it changes, then install the new pages. A savepoint
is a mark on the private version log. Pager rollback restores only the pages changed since
that mark. When foreign keys are enabled a separate, bounded log records pending violation
changes for savepoint rollback. Rewinding it can require replaying the retained history. Up to 64 named savepoints can be open at once.

Writes require UTF-8, schema format 4 or an empty database, at least 480 usable bytes per page, and
no auto-vacuum pointer maps. Reserved trailers (0–255 bytes) are opaque: their content is
preserved at the same page address, and new pages have zero trailers. Unsupported schema objects
(including expression indexes and virtual tables other than external-content
FTS5 with the default `unicode61` tokenizer) are refused on the write path rather than discarded.

### Interop and crash tests

Run `sh pkg/bsqlite/oracle/acid.sh BSQLITE SQLITE3` with `blood` on `PATH` (or `BLOOD=/path/to/blood`). On Linux use
the [pinned 3.54.0 shell](oracle/bench_acid_README.md) and strace with signal
injection. On macOS use `/usr/bin/sqlite3` and the command-line developer tools.
The historical refusal matrix predates view, trigger, REFERENCES and ALTER support. Its
`CREATE VIEW`, `REFERENCES`, `ADD COLUMN` and existing-table `CREATE TRIGGER` and `RENAME` examples are expansions,
not passing refusals.
A test-only `dyld` library traces syncs and kills the local CLI at calibrated syscall
boundaries. SQLite runs unmodified on both hosts.

The test checks every snapshot in 1,000 single-reader and 1,400 four-reader attempts
against the writer's commit range and both index endpoints. It holds readers across
stock `PASSIVE`, `RESTART` and `TRUNCATE` checkpoints, verifies byte locks and mapped
marks, and tests Busy under an actual `WRITE_LOCK`. Crash tests give each engine its
own copy to open first, then check integrity and a subsequent write. These are process
crashes, not a simulation of power loss.

## Format coverage

Every storage rule follows the SQLite 3 file-format specification:

- **100-byte database header:** magic, page size (`1` encodes 65536), read/write format
  versions `1..=2`, reserved bytes per page (`usable >= 480`), change-counter-validated page
  count (falling back to file size when counters at offsets 24 and 92 disagree), schema
  format `1..=4`, and UTF-8 encoding check.
- **Primitives & records:** big-endian `u16`/`u32`/`u64`, 1..9-byte varints, all SQLite serial
  types (including `0`/`1` integer constants, 24-bit and 48-bit signed integers, IEEE-754
  `REAL`s with `NaN -> NULL`, and text/blob spans). Record headers are decoded only up to the
  columns a query touches.
- **Overflow chains:** separate table-leaf (`X = U - 35`) and index (`X = ((U - 12) * 64 / 255) - 23`)
  local-payload split formulas (`P`/`X`/`M`/`K`), followed by 4-byte next-page links with
  `U - 4` payload bytes per overflow page.
- **Table & `WITHOUT ROWID` b-trees:** table pages `0x05`/`0x0d` (monotone signed 64-bit
  rowid verification, binary-search seeks and range scans, forward and reverse cursors) and
  index pages `0x02`/`0x0a` (interior divider records + leaves, used for secondary indexes and
  `WITHOUT ROWID` primary trees).
- **Schema bootstrap:** reads `sqlite_schema` (`sqlite_master`) from page 1 and parses
  `CREATE TABLE` (quoted `"..."`, `[...]`, and backtick identifiers, column affinities,
  `STRICT` tables including `ANY`, `WITHOUT ROWID` primary-key slot reordering, inline and
  table-level `INTEGER PRIMARY KEY` rowid aliases (including parenthesized names), clustered
  keys with repeated columns under different collations, `COLLATE`, `DEFAULT` literals for short
  pre-`ALTER` records, and `GENERATED ALWAYS AS (...) VIRTUAL|STORED` physical slot mapping),
  `CREATE [UNIQUE] INDEX` (ASC/DESC key layouts, expression-index arity, partial-index
  predicates), and `CREATE VIEW`.
- **Pager & WAL overlay:** positioned `pread` I/O (`std.sys.Fs.read_at`) with single-page
  random probes and progressive sequential readahead up to `WINDOW_BYTES` (256 KiB). Uncheckpointed
  `-wal` files are verified in streaming batches (32-byte header, big- or native-endian rolling
  checksums, salt matching, and last-commit truncation), storing only a bounded `page -> frame`
  offset map (`MAX_WAL_PAGES = 262,144`) and reading committed frame payloads on demand.

## Malformed input

By default every byte comes from an untrusted file on disk (`Database.open_writer_trusted`
is the sole explicit opt-out from full-database writer admission, reserved for
caller-vouched local files), so structural corruption fails closed with a
typed `BsError` rather than trapping, looping, or over-allocating:

- **Bounded traversals:** b-tree cursors enforce `MAX_BTREE_DEPTH = 32`, a visited-page budget
  capped at `reachable_pages(p)`, strict cell/freeblock disjointness, fragment-byte bounds
  (`<= 60`), and strict rowid monotonicity across leaf boundaries.
- **Bounded cells & memory:** cell local extents (including the 4-byte overflow pointer) are
  checked against usable page bounds before slicing; overflow chains verify hop counts,
  self-loops, and terminal zero links; buffered records, hash tables, and retained result sets
  enforce `MAX_BUFFERED_RECORD` (64 MiB) and `MAX_RETAINED` (128 MiB).
- **Safe path & sidecar checks:** symlinks, directories, FIFOs, and unreadable `-wal` /
  `-journal` sidecars fail with `i/o error` before reading.

## SQL dialect

- **Queries & sources:** `SELECT [DISTINCT | ALL]`, `VALUES (...), ...`, non-recursive
  `WITH cte[(cols)] AS (...)`, derived tables `FROM (SELECT ...)`, catalog views, `[main.]table`,
  `INNER JOIN`, `LEFT [OUTER] JOIN`, `CROSS JOIN`, comma joins, `ON`, `USING(...)`,
  `INDEXED BY` / `NOT INDEXED`, and `sqlite_schema` / `sqlite_master`.
- **Common table expressions:** a name can refer to a later definition in the same
  `WITH`. A local name shadows a table unless the reference uses `main.`.
  `AS MATERIALIZED` and `AS NOT MATERIALIZED` are accepted hints. Each referenced
  definition produces one shared result. Unused definitions are parsed without
  looking up tables. Recursive queries are unsupported.
- **Compound queries:** `UNION`, `UNION ALL`, `INTERSECT`, and `EXCEPT` (left-to-right equal
  precedence, storage-class set comparison without affinity coercion, and SQLite's per-arm
  `multiSelectCollSeq` collation inheritance).
- **Subqueries:** scalar `(SELECT ...)`, `[NOT] EXISTS (SELECT ...)`, and
  `expr [NOT] IN (SELECT ...)`, including single-key equi-correlated `EXISTS`, aggregate and
  first-row scalar projections, and self-key `[NOT] IN`.
- **Expressions:** arithmetic (`+ - * / %`, overflow-promoting to `REAL`), bitwise
  (`& | ~ << >>`), concatenation (`||`), comparisons (`= == != <> < <= > >=`),
  `IS [NOT] NULL`, `ISNULL`/`NOTNULL`/`NOT NULL`, `IS [NOT]`, `IS [NOT] DISTINCT FROM`,
  `IS [NOT] TRUE|FALSE`, `AND`/`OR`/`NOT` (3-valued logic), `[NOT] BETWEEN`, `[NOT] IN (...)`,
  `[NOT] LIKE ... [ESCAPE ...]` (UTF-8 codepoint `_`, ASCII case folding, iterative bounded
  `%` matching), `CASE` (simple and searched), `CAST(expr AS type-name)`, `COLLATE`
  (`BINARY`, `NOCASE`, `RTRIM`), hexadecimal (`0x...`) and underscore-separated numeric
  literals, and `? / ?NNN` parameters.
- **Functions:** `count(*)`, `count([ALL|DISTINCT] x)`, `sum`, `total`, `avg`, `min`, `max`,
  `group_concat(x [, sep])`, aggregate `FILTER (WHERE ...)`, plus scalar `coalesce`, `ifnull`,
  `nullif`, `iif`, `typeof`, `length`, `octet_length`, `abs`, `upper`, `lower`, `hex`,
  `char`, and multi-argument `min`/`max`.
- **SQLite drop-in surface:** `substr`, `instr`, `replace`, `trim`/`ltrim`/`rtrim`, `round`,
  `sign`, `quote`, `unicode`, `unhex`, `zeroblob`, `randomblob`, `random`, `soundex`,
  `glob`/`like`, `printf`/`format`, `concat`/`concat_ws`, `sqlite_version`,
  `changes`/`total_changes`/`last_insert_rowid`, JSON1/JSON5 (`json`, `json_valid`,
  `json_extract`, `json_set`/`insert`/`replace`/`remove`, `json_patch`, `json_array`,
  `json_object`, `json_quote`, `json_error_position`, `json_array_length`, `json_type`),
  `->`/`->>`, and date/time (`date`, `time`, `datetime`, `julianday`, `unixepoch`,
  `strftime`, `timediff`, `CURRENT_DATE`/`CURRENT_TIME`/`CURRENT_TIMESTAMP`) with SQLite
  modifiers. Missing-column `DEFAULT CURRENT_*` values and date/time `'now'` resolve per
  execution from the connection clock.
- **Connection clock and counters:** the deterministic default wall clock is
  2026-12-15T16:00:00Z (`clock_wall_ns()`) with zone offset 0. Override per connection with
  `Database.set_clock_wall_ns(mut db, wall_ns)` and `Database.set_zone_offset_s(mut db, offset_s)`
  (fixed seconds east of UTC). `changes()`, `total_changes()` and `last_insert_rowid()` follow
  statement/trigger visibility; FFI getters return busy during active execution and surface
  poison as an error.
- **Grouping, ordering & slicing:** `GROUP BY` (including parenthesized/collated 1-based
  select-list ordinals and SQLite's bare-column rule on `min`/`max`), `HAVING`, `ORDER BY`
  (`ASC`/`DESC`, `NULLS FIRST`/`NULLS LAST`, ordinals, aliases, collations), and constant
  expressions in `LIMIT` / `OFFSET` (including `LIMIT offset, count` and negative limits).

## Access paths

`--plan` prints one of:

| Plan | When |
|---|---|
| `constant row (no FROM)` | `SELECT` without `FROM` or top-level `VALUES` |
| `no rows (LIMIT 0)` | `LIMIT 0` answered before scanning or sorting |
| `count(*) by counting b-tree cells` | bare `SELECT count(*) FROM rowid_table` without decoding cells (trusted writers may also count a non-partial secondary index or single-phase equality prefix) |
| `rowid seek in the table b-tree` | `WHERE` pins rowid (or `INTEGER PRIMARY KEY`) to one integer |
| `rowid range in the table b-tree` | `WHERE` bounds rowid to an interval |
| `secondary index equality probe` | leading key `col = const` on a matching index (`< 256` hits or `INDEXED BY`) |
| `secondary index range` | leading key range on an `ASC` or `DESC` index |
| `full secondary index scan` | `INDEXED BY` on a complete index (or a partial index whose predicate is syntactically implied by `WHERE`) whose leading key is not bounded |
| `primary index scan (WITHOUT ROWID)` | `WITHOUT ROWID` table scan |
| `full table scan` | single rowid table scan (or unforced index probe reaching 256+ hits) |
| `hash join` | join with an equi-join key across compatible affinities |
| `nested-loop join` | general join without a hash equi-key |
| `derived table scan` | single CTE, view, or derived subquery source |
| `compound select` | `UNION` / `UNION ALL` / `INTERSECT` / `EXCEPT` |

## Memory & performance

- **Demand-planned record prefixes:** binding records which physical slots must be resident in
  memory for predicates, keys, or expressions; bare streamed projections write trailing
  columns directly from overflow pages in 64 KiB chunks without materializing the full blob.
- **Zero-allocation borrowed top-K rejection:** `ORDER BY ... LIMIT k [OFFSET m]` maintains a
  `k + m` max-heap and compares borrowed sort keys against the heap root before allocating an
  `OutRow`, avoiding per-row heap churn on large scans.
- **Streaming outer join cursor:** when the left-most join source is a rowid table, it streams
  directly from a `TableCursor` into a reusable tuple while probing hash-indexed inner
  relations.

- **Numeric ordering:** for an ordering on stored numeric columns and rowids,
  `query/topk.blood` decodes the sort keys from borrowed leaves. With a LIMIT it keeps only
  the best `LIMIT + OFFSET` rowids and fetches the winners; with none, one integer key
  orders bare columns by a flat slot per row, each row owned once. Text keys,
  overflowing records and unsupported expressions fall back to the general sorter
  before output.
- **Integer membership:** an all-integer `IN (SELECT ...)` set is an 8 KiB-capped
  bitset when that is smaller than open addressing, and register scans test it on
  borrowed leaves.
- **Grouped scans:** a numeric column can drive the aggregates directly. Unfiltered
  scans can also group by one arithmetic operation on a column and a numeric literal.
  A small cache remembers recent groups. Misses use the ordinary group index.
  Grouping never overrides an index plan or a rowid interval.
- **Indexed lookups:** a batch of rowid probes keeps one interior page per depth
  within a 64 KiB budget, avoiding a trip through the pager for every lookup. A `WITHOUT ROWID`
  secondary entry instead locates the primary record by every PK column in order. The writer
  and reader share the suffix rule: append missing column/collation pairs, inheriting DESC
  on explicit indexes and using ASC on implicit UNIQUE suffixes. A repeated primary-key
  column occupies a second physical slot only when its collation differs.

The [benchmark protocol](oracle/bench_acid_README.md) uses 400,000 rows, a separate
96 MiB overflow value, and five write workloads under both WAL sync settings. It
reports elapsed time and peak RSS and checks results against SQLite 3.54.0. The
following table predates output staging, the writer and numeric scan paths; use the scripts for
current measurements.

| Workload | Output bytes | Cold ms (`sqlite3` / `bsqlite`) | Warm ms (`sqlite3` / `bsqlite`) | Peak RSS KiB (`sqlite3` / `bsqlite`) |
|---|---:|---:|---:|---:|
| `count(*)` | 7 | 7.15 / 13.20 | 4.47 / 3.63 | 6,004 / 3,116 |
| `filtered_groups` (`GROUP BY kind`) | 115 | 65.89 / 55.45 | 64.66 / 51.91 | 7,744 / 3,164 |
| `indexed_equal` | 559 | 4.43 / 3.94 | 1.62 / 1.21 | 4,000 / 2,728 |
| `rowid_point` | 20 | 1.78 / 1.29 | 1.39 / 0.83 | 4,032 / 2,792 |
| `rowid_range` (`DESC`) | 2,800 | 1.84 / 1.53 | 1.19 / 0.94 | 4,072 / 2,780 |
| `scan` (`BETWEEN`, 80k rows) | 1,560,246 | 48.51 / 52.13 | 47.50 / 51.22 | 5,744 / 3,188 |
| `top10` (`ORDER BY score DESC, id LIMIT 10`) | 192 | 28.56 / 35.82 | 25.83 / 32.65 | 5,900 / 3,060 |
| `join` (400k x 7 hash join + `GROUP BY`) | 115 | 162.16 / 109.62 | 134.96 / 111.25 | 7,700 / 3,152 |
| `stream_all` (400k rows TSV) | 11,709,480 | 202.42 / 99.76 | 215.65 / 107.28 | 5,920 / 3,288 |
| `id_96` (projection skip over 96 MiB blob) | 2 | 1.79 / 1.51 | 1.29 / 0.84 | 4,056 / 2,784 |
| `late_96` (column after 96 MiB blob) | 5 | 52.63 / 39.40 | 33.89 / 19.48 | 5,996 / 3,052 |
| `body_96` (stream 96 MiB blob) | 100,663,297 | 238.32 / 40.11 | 217.02 / 20.08 | 200,500 / 3,232 |

### Write engine

Median wall time in ms over seven interleaved rounds per workload, one CLI process each, run on
a Linux x86-64 server and an Apple silicon Mac against SQLite 3.55.0. "Previous"
is the whole-image writer this engine replaces. Every run matched SQLite's output, integrity
check and table contents.

| Workload | Linux bsqlite / previous / SQLite | macOS bsqlite / previous / SQLite |
|---|---:|---:|
| Single UPDATE · WAL | 7.06 / 8.75 / 4.45 | 18.45 / 15.73 / 3.66 |
| 50 UPDATEs · WAL | 8.14 / 9.57 / 6.00 | 17.42 / 18.30 / 6.29 |
| UPDATE / SUM / UPDATE | 9.23 / 21.29 / 12.27 | 16.92 / 23.40 / 7.75 |
| INSERT 10k | 11.79 / 14.17 / 10.30 | 17.02 / 17.21 / 6.62 |
| INSERT 100k | 69.93 / 109.05 / 68.42 | 43.33 / 52.13 / 38.79 |
| VACUUM MAIN | 14.62 / 21.20 / 9.17 | 26.91 / 30.38 / 8.78 |
| SUM 200k | 3.18 / 14.44 / 8.82 | 3.81 / 7.29 / 6.88 |
| 10 commits + SUM | 17.60 / 31.06 / 21.23 | 49.86 / 54.07 / 8.75 |
| Single UPDATE · DELETE | 7.73 / 9.22 / 3.77 | 19.01 / 18.39 / 4.04 |
| 500 UPDATEs · WAL | 18.33 / 82.25 / 16.20 | 20.85 / 39.40 / 8.86 |

Peak RSS is lower than the previous writer's in every workload on both hosts (INSERT 100k:
9.1 MiB against 50.7 MiB on Linux). On macOS, bsqlite drains each commit with `F_FULLFSYNC`;
SQLite does not by default, so most of the macOS gap on small writes is sync latency. With
`PRAGMA fullfsync=ON` SQLite takes 14.08 ms for a single WAL update and 49.80 ms for 10 commits.

## Deliberate deviations and limits

- **Snapshot readers:** an unrecognized non-empty rollback `-journal`, a `-wal` with an
  unknown version or mismatched page size, or a `-wal` header that disagrees with a live
  `-shm` fails closed rather than silently serving stale main-file rows. Without a live
  index, a zeroed or torn `-wal` header is an empty log, as in SQLite's recovery.
- **Generated `VIRTUAL` columns:** physical slots around `VIRTUAL` columns map accurately
  (including in joins), while evaluating a `VIRTUAL` column itself fails `Unsupported`
  (`STORED` generated columns read normally).
- **Correlated subqueries:** single-key equi-correlated `EXISTS`, single-aggregate scalar
  subqueries, first-row scalar projections, and self-key `[NOT] IN` are decorrelated into hash
  sets; general multi-column or inequality-correlated subqueries fail `Unsupported`.
- **Window functions:** `OVER (...)`, `OVER name`, and `WINDOW name AS (...)` (including base-window
  inheritance, `PARTITION BY`, `ORDER BY` with `NULLS FIRST`/`LAST` and collations, `ROWS`/`RANGE`/`GROUPS`
  frames, and `EXCLUDE`) are supported for all 11 SQLite built-in window functions and all supported
  aggregate functions (with `FILTER`). `VALUES`, empty `IN ()` / empty row-value `IN ()`, and
  correlated subqueries containing `OVER` fail closed with `Unsupported` (matching aggregates and
  non-decorrelated subqueries), and `lift_projection` is skipped for subqueries containing `WINDOW`
  syntax. Duplicate, cyclic, or invalid unused `WINDOW` definitions are rejected with `Sql`.
- **Unsupported SQL features:** recursive CTEs (`WITH RECURSIVE`),
  `RIGHT`/`FULL`/ `NATURAL` joins, `GLOB`/`REGEXP`/`MATCH`, custom collations beyond
  `BINARY`/`NOCASE`/`RTRIM`, virtual tables, UTF-16 databases, and statements outside the supported script dialect fail with a typed diagnostic.

## Layout

All internal `.blood` files live in plain subfolders sharing flat `namespace bsqlite` (no nested `package.blood`, except the standalone `oracle/acid/` harness). Each top-level facade (`ffi.blood`, `query.blood`, `schema.blood`, `session.blood`, `sql.blood`, `tree.blood`) sits beside its matching folder.

| Path | Responsibility |
|---|---|
| `database.blood`, `memory.blood`, `error.blood` | public `Database`/`RowSet` API, `:memory:` databases, closed `BsError` set and diagnostics |
| `value.blood`, `real.blood`, `output.blood` | `Val`/`OwnedVal`, affinity coercion, 64-bit `cmp_int_real`, `%!.17g` `fmt_real`, private TSV buffering/spill |
| `session.blood`, `session/` (`control`, `schema_exec`, `writer`, `pragma`, `statement`+`/`, `pull`+`/`) | scripts, writer lease, transaction controls, `PRAGMA` settings, prepared `Statement` ownership, resumable read cursors |
| `schema.blood`, `schema/` (`catalog`, `ddl`, `alter`, `alter_rows`, `rename`, `name_sites`, `views`, `generated`, `introspect`, `fk/`) | `sqlite_schema` bootstrap, DDL parsing, atomic catalog/alter/rename edits, stored views, generated columns, introspection, foreign keys |
| `sql.blood`, `sql/` (`lexer`, `clauses`, `expr`, `bind`, `eval`, `slots`, `parameters`) | shared span lexer, Pratt expression parser, `SELECT`/`WITH`/`VALUES` grammar, name binding, 3-valued eval, expression sites and bound parameters |
| `functions/` (`scalar`+`/`, `datetime`, `json1`+`/`) | built-in scalar functions (`LIKE`, formatting), date/time functions, JSON1 parser and path engine |
| `query.blood`, `query/` (`exec`, `local_scan`, `fast_scan`+`/`, `group_scan`, `topk`, `index`+`/`, `join`+`/`, `subquery`+`/`, `relation`, `ctes`, `compound`, `aggregate`+`/`, `results`+`/`, `window/`) | plan dispatch, borrowed/fast/grouped/top-K scans, `IndexCursor` & `WITHOUT ROWID`, joins, decorrelation, CTEs, views, set ops, aggregates, windows, overflow streaming |
| `write/` (`mutation`+`/`, `fast_dml`+`/`, `upsert`+`/`, `subquery`, `view`, `drain`, `autoinc`, `trigger/`) | row mutations, prepared single-row DML, conflict arbitration, DML subqueries, view DML, `RETURNING` drain, `sqlite_sequence`, triggers and event frames |
| `tree.blood`, `tree/` (`btree`+`/`, `node`+`/`, `balance`, `bulk`+`/`, `access`, `cursor`, `lists`, `lookup`, `mutate`) | B-tree page layouts, cell layout inside one page, cursors and edits, rebalancing, sorted bulk builds for `CREATE INDEX` and `VACUUM` |
| `storage/` (`format`, `pager`+`/`, `pool`+`/`, `admit`+`/`, `snapshot_guard`+`/`, `wal`, `wal_write`+`/`, `undo_journal`, `versions`+`/`, `work`, `space`, `trace`) | 100-byte header/varints/records, pager, bounded page cache, admission checks, lock guards, WAL & rollback-journal publication, private versions, scratch spill, freelist/overflow, `TraceDisk` |
| `ffi.blood`, `ffi/` (`bind`, `calls`, `ext`, `getters`, `registry`, `volume`) | C ABI (`bsqlite_*` exports), handle registry, error metadata, image/volume open and export |
| `fts5/` | full-text search index segments, DML matching and queries |
| `oracle/` | frozen SQLite 3.54.0 differential/ACID conformance and benchmark scripts (`oracle/acid/`) |
| `*_tests.blood`, `fixtures.blood` | hermetic tests over embedded SQLite 3.54.0 fixtures, simulated crashes and the frozen compatibility suite (matching module-sibling `*_tests.blood` files sit beside their modules in the subfolders above; broader integration and compatibility suites stay at root) |

`apps/bsqlite/` (`bsqlitecli.main`) is the command-line wrapper over `pkg/bsqlite`.
