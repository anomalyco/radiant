# sql

Pure SQL database interface (`namespace sql`) shared across backend adapters (such as SQLite and PostgreSQL). Depends strictly on `std` with no FFI, `unsafe`, `std.sys.Fs`, or `std.sys.Net`.

## Service Seam

`pub service Db` exposes 11 monomorphic operations:

- Metadata & queries: `dialect`, `query`, `exec`, `exec_script`, `returning`
- Transactions: `begin`, `commit`, `rollback`, `tx_query`, `tx_exec`, `tx_returning`

Free generic helpers (`query_as`, `query_one`, `query_opt`, `scalar_i64`, `scalar_opt_i64`, `scalar_str`, `exec`, `exec_script`, `returning_one`, `returning_opt`, `returning_all`) wrap `Db` and decode rows via `sql.Row`. Scalar helpers expect a single-value record (accepting empty `columns` metadata and rejecting `columns.len() > 1`); `scalar_opt_i64` maps both 0 rows and a single `NULL` row to `None`.

## Placeholders

Hand-written queries use `?` placeholders (and `?1`, `?2` when reusing a parameter); SQLite adapters pass them straight through while PostgreSQL adapters rewrite unquoted `?` outside strings and comments into `$1`, `$2`, ... (skipping SQL that already uses `$1`). The builders in this package (`Query`, `QueryBuf`, `Update`, `patch_one`/`patch_opt`, and `migrate`) emit dialect-native placeholders directly (`?` for `Dialect.Sqlite`, `$1`, `$2`, ... for `Dialect.Postgres`).

## Values & Errors

`Val` carries UTF-8 application-level values: `Null`, `Bool(bool)`, `Int(i64)`, `Real(f64)`, `Text(str)`, and `Bytes(Vec<u8>)`. Backends validate UTF-8 at the boundary; raw non-UTF-8 text remains on backend-specific APIs. `Val.as_bool` (and `FromVal` for `bool`) accepts `Val.Bool` as well as `Val.Int(0)` / `Val.Int(1)` for backends without a dedicated boolean storage class, rejecting all other integers. `FromVal` range-checks narrowing integer conversions (`i8`–`i32`, `u8`–`u64`) and fails with `SqlError.Decode` on overflow or mismatch.

`SqlError` (`Copy, Eq, Show`) unifies backend and decoder failures: `Connection`, `Busy`, `Timeout`, `UniqueViolation`, `ForeignKeyViolation`, `Constraint`, `Syntax { at }`, `NotFound`, `Decode`, `Transaction`, `MigrationMismatch { version }`, `Usage`, and `Internal`.

## `@derive(sql.Row)`

`sql.Row` is a strictly pure trait (`columns() -> Vec<str>`, `from_indexed(r: Record, map: [u32]) -> Self from {} fails { SqlError }`). Derive it on non-linear structs with named fields:

```blood
@derive(sql.Row)
pub struct Todo {
    pub id: i64,
    pub title: str,
    pub note: Option<str>,
    pub completed: bool,
    @sql.Row(column: "ord")
    pub order: i64,
}
```

- Supported field types: `bool`, `i8`, `i16`, `i32`, `i64`, `u8`, `u16`, `u32`, `u64`, `f32`, `f64`, `str`, `Vec<u8>`, and single-level `Option<T>` of those types.
- Use `@sql.Row(column: "...")` to rename a field's column (must be non-empty).
- Non-structs, linear structs, tuple structs, refined fields, unknown attribute keys, duplicate resolved column names across fields, nested `Option<Option<T>>`, and other field types are refused at compile time.
- **Column resolution & duplicates:** `resolve_columns` maps requested names to column indices once per query (skipped when a result set has 0 rows so `query_one` returns `NotFound` and `query_opt` returns `None` even when a backend omits column metadata on empty results). Duplicate entries in `requested`, missing requested columns, duplicate matching columns in `Rows.columns`, and indices past `u32` fail with `SqlError.Decode`. Extra unrequested columns (including duplicates among them) are ignored. By contrast, `Rows.column_index` returns the index of the first matching column.

## Transactions & `InTx`

`tx` (`TxMode.Deferred`), `tx_write` (`TxMode.Immediate`), and `tx_with` open a scoped `linear struct Tx` and attach a `defer` rollback guard. Normal return commits; an error from the body or from `commit` triggers `Db.rollback(id)` (ignoring rollback failures) while preserving the primary error.

`Tx` mirrors the top-level helpers (`query_as`, `query_one`, `query_opt`, `scalar_i64`, `scalar_opt_i64`, `scalar_str`, `exec`, `returning_one`, `returning_opt`, `returning_all`) against `Db.tx_*`.

Wrap existing `needs { sql.Db }` helpers with `provide { sql.InTx(tx.id()) } { ... }`. `InTx` serializes operations with the outer `Db` under a `Mutex`, routes `query`/`exec`/`returning` through `Db.tx_*`, ignores `TxMode` on `begin`, translates nested `begin`/`commit`/`rollback` into strictly LIFO savepoints with distinct monotonic handles (never colliding with `tx_id`) and monotonic names (`sp_1`, `sp_2`, ...), rejects unknown, retired, or out-of-order handles with `SqlError.Transaction`, and rejects `exec_script` with `SqlError.Usage` while healthy. If `ROLLBACK TO SAVEPOINT` fails, `InTx` does not issue `RELEASE SAVEPOINT` or pop state and poisons itself (likewise on failed cleanup `RELEASE SAVEPOINT` or an out-of-order rollback of a live non-top savepoint), failing all subsequent fallible `InTx` operations (including `exec_script`) with `SqlError.Transaction` while infallible `dialect` remains available. Callers catching an inner `sql.tx` error inside `InTx` must roll back the outer `Tx` when `InTx` is poisoned (because the outer `Tx` commits against the outer `Db`). Because `tx`/`tx_write`/`tx_with` expand their closure inline, invoke nested `sql.tx` blocks inside a `needs { sql.Db }` helper function rather than directly inside the enclosing `tx` closure.

## Composable Queries (`Query`, `QueryBuilder`, `SqlParam`)

`Query` is a dialect-neutral parameterized SQL value storing static literal text in one buffer alongside non-decreasing byte offsets for its bound `Val` slots. Because placeholder syntax is deferred until `build(dialect)`, the same `Query` can render for either `Dialect.Sqlite` (`?`) or `Dialect.Postgres` (`$1`, `$2`, ...) and splice inside an outer `QueryBuilder` without rewriting literal text (including `?` inside SQL string literals).

- Tier 1 protocol: `sql.begin(holes, static_bytes) -> QueryBuilder`, `lit(s)` (accepts all `n + 1` alternating chunks, including empty `""`), `val(x)` (takes `x: T` by read where `T: SqlParam`), and `finish(move b) -> Query`. (Once the pinned bootstrap seed carries `@interpolator` / `TaggedFormat`, adding `@interpolator` to `sql.begin` enables `sql"..."` / `sql"""..."""` syntax directly.)
- Deferred errors: construction is infallible so helper functions can return `Query` without `?`. The first encoding or validation failure (such as `u64 > i64::MAX`, an empty `list`, or an invalid `ident`) is stored on the builder, turns further appends into no-ops, propagates across nested embedding, and is returned by `build` and all execution helpers without calling `Db`.
- `SqlParam`: pure trait implemented for all built-in `ToVal` types (`bool`, `i8`–`i64`, `u8`–`u64`, `f32`, `f64`, `str`, `Vec<u8>` as a single BLOB, `Val`), `Option<T: ToVal>`, and `Query` (fragment splicing). Custom `ToVal` types can add a one-line `impl sql.SqlParam` delegating to `QueryBuilder.push_to_val` (alongside `push_val`, `push_query`, and `record_error`) or wrap values with `sql.bind(x)`. Convert borrowed `view str` slices with `.to_owned()` (matching `ToVal` and `sql.text`).
- Fragment helpers (each returns `Query`): `sql.frag(s)` (static SQL fragment), `sql.unsafe_raw_sql(s)` (explicit opt-in for allowlisted dynamic tokens such as `"ASC"` / `"DESC"`; never pass untrusted input), `sql.ident(name)` (validated eagerly via `validate_ident` and quoted per dialect at build time: backticks on `Dialect.Mysql`, double quotes on SQLite, PostgreSQL, and DuckDB), `sql.list(xs)` (parenthesized `(?, ...)` / `($k, ...)` for `IN` clauses; records `SqlError.Usage` on empty slices, matching `QueryBuf.push_in`, and kept explicit so `Vec<u8>` remains a single BLOB parameter), and `sql.bind(x)` (single `ToVal` hole).
- Prepared-statement metadata: `with_stmt_id(id)` (`0` means untagged), `with_prepare(mode)` (`PrepareMode.Auto` default, or `PrepareMode.None`), `stmt_id()`, and `prepare_mode()`. When `stmt_id != 0` or `prepare != PrepareMode.Auto`, `Query.exec`, `query_as`, `query_one`, `query_opt`, `scalar`, and `scalar_opt` route through `Db.exec_stmt` / `Db.query_stmt`; otherwise they call `Db.exec` / `Db.query`. Splicing a tagged `Query` into `QueryBuilder` (or clause combinators) does not carry `stmt_id` or `prepare` into the composed query; set them on the final `Query` instead. Standalone `returning_*` runners always call `Db.returning` (`Db` has no `returning_stmt`).
- Inspection & runners: `build(dialect) -> (str, Vec<Val>)` (borrows `q` and delegates to `QueryBuf` for checked 1-based `$N` numbering), `is_ok`, `is_empty`, `param_count`, `exec`, `query_as<T>`, `query_one<T>`, `query_opt<T>`, `scalar<T>` (single row/cell via `FromVal`; fails `NotFound` on 0 rows), `scalar_opt<T>` (`None` on 0 rows or `NULL`, matching `scalar_opt_i64`), `returning_one<T>`, `returning_opt<T>`, and `returning_all<T>`. Inside a transaction, run under `provide { sql.InTx(tx.id()) }` (matching `Update`).

## Batches (`Batch`, `BatchResults`)

`sql.batch()` (and `Batch.with_capacity(cap)`, clamped upfront to 4,096) returns a `linear struct Batch` wrapping `Db.run_batch` so a queued batch can never be silently dropped without calling `run` or `discard`:

- Queue heterogeneous `Query` values with `exec` (`ExecSlot`), `query_all<T: Row>` / `returning_all<T: Row>` (`RowsSlot<T>`), `query_opt<T: Row>` / `returning_opt<T: Row>` (`OptSlot<T>`), and `query_one<T: Row>` / `returning_one<T: Row>` (`OneSlot<T>`). Each slot exposes `index()` and is stamped with a process-unique batch ID.
- `Batch.run(move b) -> BatchResults needs { Db } fails { SqlError }` fails with the first deferred `SqlError` on any queued `Query` before calling `Db`. An empty batch still calls `Db.run_batch([])` so a poisoned `InTx` or pool fails with `SqlError.Transaction`. Any `returning_*` operation fails with `SqlError.Usage` before calling `Db.run_batch` when `!Db.dialect().caps().has_returning` (such as `Dialect.Mysql`). Each `Query` is rendered independently for `Db.dialect()`, preserving its `stmt_id` and `prepare` mode in `BatchOp`. If `Db.run_batch` returns a mismatched number of outputs, `run` fails with `SqlError.Internal`.
- `Batch.discard(move b)` abandons a batch without calling `Db`.
- Decode results via `BatchResults.exec`, `rows<T>`, `opt<T>`, and `one<T>` (plus `len` and `is_empty`). Slots belonging to another batch (including a discarded one), out-of-bounds indices, and mismatched `BatchOut` variants fail with `SqlError.Usage` rather than trapping.

## Dynamic Queries (`QueryBuf`) & `Update`

`QueryBuf` is an append-only, dialect-aware parameterized SQL builder (`Dialect.Sqlite` emits `?`; `Dialect.Postgres` emits strictly 1-based monotonic `$1`, `$2`, ... with checked `u64` overflow via a `0` exhausted sentinel):

- Constructors: `QueryBuf.new(dialect)`, `QueryBuf.with_sql(dialect, initial)`, `QueryBuf.with_capacity(dialect, sql_cap, param_cap)`, and `QueryBuf.for_db()` (reads `Db.dialect()`).
- Builders: `push_sql`, `push_val`, `push_bound` (atomic prefix + placeholder + value), `push_ident`, `push_separated` (empty slice is a no-op), and `push_in`. `push_in` emits `IN (?, ...)` / `IN ($k, ...)` and fails with `SqlError.Usage` without mutating the buffer when given an empty slice (avoiding invalid `IN ()` on PostgreSQL and accidental `NOT IN` inversion from implicit `1 = 0`).
- Accessors: `sql() -> str` (clones so calls like `sql.query_as(q.sql(), q.params())` work directly), `params() -> [Val]`, `param_count()`, `is_empty()`, `dialect()`, `reserve(extra_sql, extra_params)`, and `finish(move q) -> (str, Vec<Val>)` (moves without cloning).

`validate_ident(name)` enforces `^[A-Za-z_][A-Za-z0-9_]*$` up to `MAX_IDENT_LEN` (128 bytes), failing `SqlError.Usage` on empty strings, leading digits, whitespace, quotes, semicolons, dots, NUL bytes, comment markers, or non-ASCII bytes. `QueryBuf.push_ident`, `Update`, and `patch_one`/`patch_opt` emit validated identifiers quoted per dialect (backticks on `Dialect.Mysql`, double quotes on SQLite, PostgreSQL, and DuckDB) so reserved keywords like `order` or `user` cannot cause syntax errors.

`Update` constructs safe `UPDATE` statements:

- `Update.new(table)` validates `table`.
- `set`, `set_null` (emits `"col" = NULL` without a bind slot), `set_patch`, and `set_if_some` validate `col` and reject duplicate `SET` assignments with `SqlError.Usage`.
- `where_eq` and `where_sql` combine predicates with `AND` (parenthesizing raw clauses when more than one predicate is present). `where_sql` counts only unquoted bare `?` placeholders (skipping single/double/backtick quotes, `--` and nested `/* */` comments, and `$tag$...$tag$` literals; other marker forms such as `$N`, `:name`, and `@name` pass through unchecked), rejects numbered `?N` placeholders, bare `\r` (not `\r\n`) followed by further bytes inside `--` line comments, empty/comment-only clauses, and count mismatches with `SqlError.Usage`, rejects unterminated spans with `SqlError.Syntax { at }`, terminates a trailing `--` line comment without a trailing newline (including one ending in a single `\r`, yielding `\r\n`) by appending `\n` so it cannot swallow `)`, `AND`, or `RETURNING`, and rewrites `?` to `$k` on `Dialect.Postgres`.
- `returning(cols)` (non-empty validated list) and `returning_star()` append `RETURNING`.
- `build(dialect) -> (str, Vec<Val>)` fails with `SqlError.Usage` if zero columns are set, if no `WHERE` clause was supplied without calling `allow_unbounded()`, or if `dialect` is `Dialect.Sqlite` and two `SET` columns differ only by ASCII case (PostgreSQL keeps distinct-case quoted identifiers).
- Convenience runners `exec`, `returning_one<T>`, `returning_opt<T>`, and `returning_all<T>` build for `Db.dialect()` and delegate to `sql.*`. The `returning_*` runners default to `RETURNING <T.columns()>` when neither `returning` nor `returning_star` was called (failing `SqlError.Usage` if `T.columns()` is empty or contains an invalid identifier).

## Partial Updates (`ToVal`, `Patch`, `@derive(sql.Patch)`)

Partial updates reuse `std.FieldPatch<T>` (`.Unchanged`, `.Clear`, `.Set`) directly alongside `std.Json`:

- `ToVal` is a strictly pure single-cell encoder (`from {} fails { SqlError }`) covering `bool`, `i8`–`i64`, `u8`–`u64` (rejecting `u64 > i64::MAX` with `SqlError.Usage`), `f32`, `f64`, `str`, `Vec<u8>`, `Val`, and `Option<T>`.
- `Patch` is a strictly pure trait (`fn apply(patch: Self, mut up: Update) fails { SqlError }`). `.Unchanged` skips the column, `.Clear` (and `.Set(.None)` on `FieldPatch<Option<T>>`) emits `"col" = NULL` with no bind slot, and `.Set(v)` binds `ToVal.to_val(v)`.
- `@derive(sql.Patch)` supports non-linear structs with named `std.FieldPatch<T>` fields (including `std.FieldPatch<Option<T>>` of a single level; 0-field structs emit a no-op). Only `@sql.Patch(column: "...")` is accepted. Non-structs, linear structs, tuple structs, refined fields, non-`FieldPatch` fields, nested `Option<Option<T>>`, unknown/duplicate attribute keys, empty or invalid `column` identifiers (checked via `validate_ident`), and duplicate resolved column names across fields are refused at compile time.
- `patch_one`, `patch_opt`, `Tx.patch_one`, and `Tx.patch_opt` run `UPDATE ... RETURNING <T.columns()>` when at least one column changes, or `SELECT <T.columns()> FROM "table" WHERE "id_col" = <placeholder>` when every field is `.Unchanged`. Empty `T.columns()` fails with `SqlError.Usage`.

## Forward-Only Migrations (`Migration`, `migrate`)

`Migration { version: i64, name: str, up: str }` and `migrate(migrations: [Migration]) -> u64 needs { Db } fails { SqlError }` apply embedded forward-only migrations without requiring `std.sys.Clock`:

- Preflight checks the entire slice in memory before calling `Db`: metadata (strictly ascending `version > 0`, non-blank ASCII-whitespace/UTF-8-BOM `name`), non-empty statements, terminated lexical spans (not full backend SQL grammar), no bare `\r` (not `\r\n`) inside `--` line comments, and rejection (skipping leading UTF-8 BOMs, whitespace, and comments) of top-level transaction-control statements (`COMMIT`, `END`, `ROLLBACK`, `ABORT`, `BEGIN`, `START`) with `SqlError.Usage`.
- Rejects `Dialect.Mysql` with `SqlError.Usage` (when `migrations` is non-empty, after preflight) before creating `schema_migrations` or running any DDL or query, because MySQL DDL causes an implicit commit.
- Creates `schema_migrations (version, name, checksum)` via `Db.exec` (`INTEGER PRIMARY KEY` on SQLite, `BIGINT PRIMARY KEY` on PostgreSQL and DuckDB). Checksums are 64-character lowercase SHA-256 hex digests (`migration_checksum`). Assumes a single concurrent migrator (`schema_migrations` creation and reading applied rows run outside `tx_write`).
- Verifies checksums of all supplied already-applied versions (failing `SqlError.MigrationMismatch { version }` before applying anything) and rejects pending versions below the highest already-applied version with `SqlError.Usage`. Already-applied versions absent from `migrations` are ignored.
- Splits each `up` script on top-level `;` outside `'...'`, `"..."`, `` `...` ``, `--`, nested `/* ... */`, and `$tag$...$tag$` spans (note: SQLite `CREATE TRIGGER ... BEGIN ...; END;` blocks containing internal semicolons are not split-aware). Executes each pending migration's statements and inserts its `schema_migrations` row inside one `tx_write` (`TxMode.Immediate`) transaction so failures roll back atomically. Re-running on an up-to-date database returns `0`.
