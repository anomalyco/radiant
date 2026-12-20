# diff

`pkg/diff` compares byte strings, writes unified patches and applies a single file's patch in
pure Blood. It needs no capabilities. `apps/bdiff` handles files, directories and terminal output.
`bdiff OLD NEW` prints a normal diff; use `bdiff -u OLD NEW` for a patch.

```blood
let old = "port = 8000\n"
let new = "port = 8080\n"
let patch = diff.format_unified(old, new, "before", "after", 3)
let rebuilt = diff.apply_unified(old, patch)?
assert rebuilt.view_of().eq(new)
```

## Choose the result you need

| Call | Result |
| --- | --- |
| `diff_lines(a, b)` | Maximal runs of `Equal`, `Delete` and `Insert`, with bounded work for editor use. |
| `Differ.new(move base)` | Reusable base and scratch space for comparing a series of revisions. |
| `stats(edits)` | Total added, deleted and unchanged lines in the raw script. |
| `group_hunks(edits, context)` | Owned hunks with display ranges and clipped context. |
| `format_unified(a, b, label_a, label_b, context)` | A unified patch with the GNU alignment policy. Identical inputs produce zero bytes. |
| `format_unified_raw(a, b, label_a, label_b, context)` | The same patch with byte labels, including non-UTF-8 names. |
| `compare(a, b, options, context)` | Original line offsets and a script for filtering, counting or rendering several formats. |
| `same_lines(a, b, options)` | One-to-one comparison with case and space folding, without allocating a script. |
| `is_binary(d)` | Whether the first 8 KiB contains a NUL. The CLI probes the first 4 KiB for Linux diffutils compatibility. |

`str` coerces to `[u8]`. Line offsets are zero-based. Each `Edit` has an `op`, `a_start`, `a_len`,
`b_start` and `b_len`. Runs cover both inputs in order. A deletion consumes only A and an
insertion only B. A replacement is a deletion followed by an insertion. A physical line includes
its newline, so a missing last newline is a change.

### Compare successive revisions with one base

```blood
let base: Vec<u8> = []
base.push_bytes("north\nsouth\n")
let d = diff.Differ.new(move base)
for revision in ["north\nwest\n", "north\neast\nsouth\n"] {
    d.update(revision, .Standard)
    let counts = diff.stats(d.edits())
    assert counts.added == 1
}
```

`d.original()` borrows the fixed base. `update` only borrows the revision during the call.
Consume the view from `d.edits()` before the next update. Use `.Minimal` for a shortest
script. Standard mode bounds the work and may choose different ties from `diff_lines`.

The differ retains line offsets, edits and search buffers. It builds the base dictionary
only if the sparse search misses, then reuses it. Larger revisions or deeper searches
can grow the buffers. Updates that fit warmed storage need no new buffers.

### Count only the changes that would print

```blood
let a = "top\n\nhere\nold\nkeep\nend\n"
let b = "top\nhere\nnew\nkeep\n\nend\n"
let c = diff.compare(a, b, diff.Options { ignore_blank: true }, 0)
let s = c.visible_stats(a, b)
assert s.added == 1 && s.deleted == 1 && s.equal == 5
```

`-B` hides whole changes made up of blank lines. Here the extra blank on each side is
separate from the `old` → `new` change. A blank line next to `new` in the same replacement
would count. `visible_stats` counts before adding display context. Its unchanged count is the
number of lines in A minus visible deletions. Without filtering, `stats(c.edits)` counts every
edit, including the two blanks.

`Options.space` selects `Exact`, `Trailing` (`-Z`), `Change` (`-b`) or `All` (`-w`).
`ignore_case` folds ASCII. The comparison keys never replace the original bytes in the output.
`same_lines` returning false does not settle a `-B` comparison: only a script identifies a
whole blank change. Use `c.changed(a, b)` for the final answer.

### Stream a patch without collecting the hunks

Pass the same inputs and context to `compare` and `c.next(a, b, context, mut at)`, starting
at `at = 0`. Each `Section` gives half-open line ranges `[a0, a1)` and `[b0, b1)`. Use
context zero for normal output. A patch merges changes separated by at most twice the
requested context. An ignored change joins a preceding change only inside its trailing context.

Write the two titles with `push_title` once, before the first visible section. For each section
create `Unified {}` and call `writer.push(mut out, a, b, c, section, base, presentation, limit)`.
On `false`, drain and clear `out`, then call again with the same writer. On `true`, the section
is complete. `base` is zero unless the caller has skipped matching lines. `Rows` exposes the
same resumable line writer for other formats. A line can span many drains; a prefix, escape,
tab stop or missing-newline marker can extend the buffer a few bytes past `limit`.

### Applying a patch

`apply_unified` compares every context and deleted line byte for byte against the line its header
names and fails `PatchError.Mismatch { at }` with the index of the patch line that did not match,
including a hunk whose header names a line past the end of the base file. It applies one file at a
time: a second `--- ` or `diff --git ` header fails `PatchError.MultiFile { at }` instead of
pouring the next file's hunks into this one. It never guesses and never writes a partial file.
`format_unified` then `apply_unified` round trips to `b` exactly, missing trailing newline and CRLF
included. Identical inputs need no patch; applying an empty patch returns `NotAPatch`.

`format_unified_raw` writes the same patch from exact label bytes, so a path that is not UTF-8
still prints as itself; labels containing `\n` or `\r` are C-quoted so they stay on one header
line. `format_unified` is that writer over UTF-8 labels. `hunk_header` reads
one `@@` line's starts and counts with the parser `apply_unified` uses, so a pager coloring a
patch it did not make never grows a second parser that can disagree with the applier.

## How a small edit stays small

1. **Trim equal edges before indexing.** `diff_lines` and `format_unified` skip matching
   whole lines. `window` returns the byte ranges plus a line count for the skipped prefix.
   For a patch, `context_gap(context)` keeps room both to slide repeated lines and to print
   context. The CLI compares regular files in bounded chunks from both ends, then touches the
   changed window through read-only mappings. Brief comparisons can stop on the first mismatch.
2. **Try a short script.** The editor and minimal report search directly on line offsets.
   After two matching rows, a SIMD byte scan and a binary search skip the rest of the run.
   A bounded triangular trace records the furthest row on each diagonal. A hit is exact;
   a miss leaves no edits behind. Standard reports also try this when a local match is ambiguous or missing.
3. **Choose anchors or a report.** `diff_lines` uses patience anchors on large ranges. It
   pairs lines unique on both sides, finds an increasing chain and solves the gaps.
   `compare` and `format_unified` instead use the GNU-style report policy: discard lines
   with no possible match and filter isolated frequent rows deep in a rewrite. `-d`
   (`Options.algorithm = .Minimal`) keeps all candidates and searches for a shortest script.
4. **Verify matches.** An open-addressed dictionary indexes distinct lines on the shorter
   side. Every hash hit needs a byte comparison. The search works on 32-bit class numbers.
   A mark per original line lets it map the surviving matches back without a reverse index.
5. **Search from both ends.** Myers keeps two rows, one 32-bit cell per reachable diagonal.
   At odd distances the forward row crosses the previous backward row. At even distances
   both rows have advanced. The first crossing in descending diagonal order breaks ties.
   An explicit stack holds the resulting subproblems, with no history of prior rows.
6. **Align ambiguous runs.** A changed block can slide over an adjacent identical line.
   Prefer a position that lines up with a change on the opposite side; otherwise use the
   latest legal position. The requested context determines how far a patch can slide into
   the matching edges.

`compare` retains full line offsets for callers that want random access. To limit them to
a window, pass the slices from `window` and use its `base` when writing ranges. Full rewrites
still require space proportional to the indexed lines and distinct keys.

## Limits

- Patience and GNU-style reports can choose different valid scripts. Standard reports cap
  total search work at `REPORT_BUDGET`; an unresolved rectangle becomes a replacement.
  Minimal search can take quadratic time. A range with at least `SLOT_LIMIT` lines on
  either side falls back to a replacement before a class index could overflow.
- `apply_unified` handles one file and checks context exactly. A patch emitted with ignore
  flags describes only the visible changes, so use an exact comparison for a round trip.
- The CLI targets GNU diffutils in the C locale. Column widths and case folding are byte-based.

## Edit matcher benchmark: one 5 MiB edit

One call of `blood_edit_replace` (`pkg/diff/edit_match.blood`) over a 5 MiB (5,242,880 B) source,
measured on one Linux x86-64 box under Bun 1.4.5, median of 60 warm calls, against the real
`edit.ts` logic transcribed from `packages/core/src/tool/plugin/edit.ts` (`applyEdit`, median of 5).
"before" is the same call on the tree this work started from:

| 5 MiB source, one edit | js | before (native / wasm) | after (native / wasm) |
|---|---|---|---|
| typographic quotes on every line, fuzzy hit | 31.3 ms | 28.7 / 49.0 ms | **2.49 / 2.54 ms** |
| typographic quotes on every line, miss | 99.6 ms | 36.5 / 62.4 ms | **7.33 / 8.67 ms** |
| real source, exact hit | 6.3 ms | 12.2 / 16.9 ms | **0.45 / 0.57 ms** |
| real source, fuzzy hit | 6.5 ms | 12.6 / 16.7 ms | **0.46 / 0.57 ms** |
| real source, miss | 96.4 ms | 19.0 / 32.0 ms | **2.39 / 3.21 ms** |

The 27x on the exact hit is the search itself: `std.bytes.find` probes the needle's two rarest bytes
at their own distance instead of stopping at every occurrence of its first byte. The 11x on the
typographic hit is the 5 MiB normalized copy that no longer exists. The wasm module carries no
imports, so its 0.57 ms is the same algorithm on its own allocator.

## jsdiff-compatible patches

`jsdiff_runs(a, la, b, lb)` reproduces `diff@8.0.4`'s line diff: the same forward Myers search,
the same tie-break ("branch from the path whose old position is farther along, an insertion when
they tie"), the same diagonal-window pruning at the graph's edges, and the same run order — so the
hunks are what `structuredPatch` builds, not merely a valid diff. `jsdiff_patch` then formats them
exactly as `formatPatch` writes them: `Index:` / 67 `=` / `---` / `+++` headers on request, both
counts in every `@@` header (even `1`), the line-before-the-change rule for a zero-length side,
and `\ No newline at end of file` where a line lacks its newline.

The exact search is capped at `JS_MAX_D = 4096` levels and `JS_WORK_BUDGET = 8e6` diagonal visits,
with the trace as one `i32` per diagonal (no frontier objects, no stored components). A rewrite
past that cap — the post-formatter cliff where jsdiff's Myers goes quadratic — falls back to
`diff_prepared`'s bounded patience-Myers script: the same file still round-trips exactly, with a
different tie-break. That is the one case where the bytes differ from jsdiff, and the measurement
of it is 70x faster rather than identical.

## The edit matcher

`edit_matches(source, search)` is `edit.ts`'s `matchView` in bytes: the exact LF view first, then
the typographic quote/dash/space normalization, then a line block compared after `trimEnd`, with
the same overlap filter on the candidates. `edit_apply` builds the replacement the way the tool
commits it, including `withRegionEndings` (a replacement line that keeps a region line reuses that
line's ending). Spans are byte offsets; `edit.ts` reports UTF-16 code units.

Three details are the tool's, not a diff's, and each one is a test:

- **A pair that differs only in `\r` is a different edit.** `oldString` and `newString` that are
  equal once every `\r` is removed ask to change the line endings themselves, so `oldString` is
  found in the source *as written* and `newString` is written back verbatim — no LF view, and no
  ending restored from the text it replaced. `"a\r\nb\r\n"` with `"\r\n"` → `"\n"` is `"a\nb\n"`,
  and `"a\rb\r\nc"` with `"\r"` → `""` is `"ab\nc"`. The same pair over a source that spells the
  ending the other way is a miss on those exact bytes, exactly as the tool reports it.
- **`newString` splits on `"\n"` alone.** The region it replaces splits on `/\r?\n/`, but the
  replacement does not: a bare `\r` immediately before a `\n` in `newString` is content that
  survives, so `"\r\r\n"` becomes `"\r\n"`, not `"\n"`.
- **A headerless patch of two identical files is one newline.** `formatPatch` ends in
  `lines.join("\n") + "\n"`, and with no header option and no hunk there are no lines:
  `diff@8.0.4` answers `"\n"`, not `""`.

Line keys are 64-bit hashes of the normalized, right-trimmed text, computed in one pass: an ASCII
line is hashed eight bytes at a time, a typographic line is normalized into a 160-byte stack buffer
(the allocation only happens for a line longer than that) and hashed the same way, and a source
with no `C2`/`E2`/`E3` byte skips the typographic pass entirely. The typographic pass itself never
builds the normalized file: it walks the source with a 32-lane mask to the next byte a match could
start at (the needle's first byte, or a typographic lead that normalizes to it) and compares eight
bytes at a time, so one pass over a 5 MiB file replaces a 5 MiB normalized copy, a second search of
it, and a walk back for every match.

## C11 and wasm32 ABI

`ffi.blood` exports ten functions over `(ptr, len)` slices, so one source builds both a native
`--cdylib` and a freestanding `wasm32-unknown-unknown` module:

```sh
blood build pkg/diff --cdylib --target wasm32-unknown-unknown -o libblood_diff.wasm
blood build pkg/diff --cdylib -o libblood_diff.so --emit-header blood_diff.h
```

`blood_diff_unified` writes the jsdiff patch; `blood_diff_patch` fuses it with the `additions`,
`deletions` and `hunks` counts in a 16-byte header; `blood_diff_lines` is the structured script
(16-byte header, then 40-byte runs); `blood_edit_find` answers spans and the matched tier;
`blood_edit_replace` answers the replaced file. Every writer returns the total length it needs and
writes `min(total, cap)`, so one `cap == 0` call sizes a buffer and a short buffer is a truncation,
never a store past its end. A header field that cannot state its value in 32 bits answers `-1`
instead of dropping its high bits. Nothing traps on arbitrary bytes, and malformed UTF-8 is
compared as opaque bytes rather than decoded.

Two things the caller owns, because the ABI cannot see past its own edges:

- **A pointer and its length are one promise.** `(NULL, 0)` is the one legal null, and it is how a
  sizing probe asks for a length without lending a buffer. `(NULL, n)` for `n > 0`, or a length no
  machine could hold, is a contract violation rather than a diff: the slice cannot be formed and
  the generated wrapper rejects it before the function runs. A non-null pointer must name live
  memory for the entire slice, and the output must not overlap an input.
- **A JavaScript string is UTF-16; these bytes are UTF-8.** `Buffer.from(text, "utf8")` replaces
  every unpaired surrogate (`0xD800..0xDFFF`) with U+FFFD — three bytes where the caller's code
  units held one — so every byte offset and span afterwards describes a different string than the
  one in the caller's hand. Reject or pass through unpaired surrogates before encoding (which is
  what `edit.ts`'s own `String` comparisons assume), and convert an answered byte offset back with
  one `Buffer.byteLength` per offset. Such bytes never trap here; the package simply answers about
  the text it was handed.

```blood
fn abi_unified(file_a: [u8], file_b: [u8], old: [u8], new: [u8],
               hdr_a: [u8], hdr_b: [u8],
               context: u32, flags: u32, mut out: [u8]) -> i64
fn abi_patch(file_a: [u8], file_b: [u8], old: [u8], new: [u8],
             hdr_a: [u8], hdr_b: [u8],
             context: u32, flags: u32, mut out: [u8]) -> i64
fn abi_lines(old: [u8], new: [u8], mut out: [u8]) -> i64
fn abi_edit_find(source: [u8], search: [u8], mut out: [u8]) -> i64
fn abi_edit_replace(source: [u8], search: [u8], replacement: [u8], flags: u32, mut out: [u8]) -> i64
```

### Link a C program with pkg-config

From a workspace loaded for `bdiff`, use the same target, version, compiler, database and
CPU settings as the executable. The staging script writes the shared library, generated C11
header and `blood_diff.pc` under one prefix. You can move that directory before linking.

```sh
prefix=$(mktemp -d)
tools/stage-bdiff-lib.sh "$target" "$version" "$blood" "$db" "$prefix"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
cc -std=c11 apps/bdiff/test/abi.c $(pkg-config --cflags --libs blood_diff) -o "$prefix/check-diff"
"$prefix/check-diff"
```

`pkg-config` supplies the include path, library path and runtime search path. The client
compares two revisions against one base and checks the first diff against the one-shot API.

Use `macos-arm64` on Apple Silicon or `linux-x64` / `linux-x64-baseline` on x86-64 Linux.
For `linux-arm64` cross builds, use the CLI's AArch64 driver and sysroot. If the driver
selects LLD itself, append `-Wl,--undefined-version` to the shared-library link for optional
hidden runtime symbols. `--no-undefined` still rejects unresolved references.

### Compare revisions against one base

`blood_differ_new(base, len)` copies the base once and returns an opaque `uint64_t` handle.
Zero means registration failed. The caller can release the base immediately. Each update borrows
the revision, labels and output only for that call. Reuse the handle to keep the line indexes,
search scratch and patch buffers at their high-water capacities.

```c
enum { BDIFF_MINIMAL = 1 };
uint64_t h = blood_differ_new(base, base_len);
if (h) {
    int64_t need = blood_differ_lines(h, rev, rev_len, 0, NULL, 0);
    if (need > 0 && (uint64_t)need <= cap)
        blood_differ_lines(h, rev, rev_len, 0, out, cap);
    blood_differ_free(h);
}
```

- `blood_differ_lines(h, rev, rev_len, flags, out, cap)` writes the same little-endian
  16-byte header and 40-byte records as `blood_diff_lines`.
- `blood_differ_unified(h, rev, rev_len, old_label, old_len, new_label, new_len, context,
  flags, out, cap)` writes `---` and `+++` labels with no header suffixes. With `flags = 0`
  this is `blood_diff_unified` with `BDIFF_FILE_HEADERS` (4) and empty suffixes.
- For both calls, `flags = 0` uses jsdiff ordering and its bounded fallback. `BDIFF_MINIMAL`
  (1) selects the shortest insertion/deletion script, which may resolve ties differently.
  The one-shot header flags are separate. Invalid flags or an invalid, stale or busy handle
  return `-2` without writing. A short buffer still gets the prefix and the full length.
- Serialize calls on one handle. `blood_differ_free` releases its storage and ignores zero,
  invalid, busy and previously freed handles. A busy handle still needs freeing after use.

Use `bigint` for handles and writer results in Wasm and `bun:ffi`. The native library catches
a nonempty null slice at the ABI boundary and returns zero from the constructor. Freestanding
Wasm traps before entering Blood on that input. Check the range first for a zero-on-error API:

```js
function newDiffer(w, ptr, len) {
  if (!Number.isInteger(ptr) || !Number.isInteger(len) ||
      ptr < 0 || len < 0 || ptr > 0xffffffff || len > 0xffffffff ||
      (ptr === 0 && len > 0) || ptr + len > w.memory.buffer.byteLength) return 0n;
  return w.blood_differ_new(ptr, len);
}
```
