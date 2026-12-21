# pkg/verify: stateful model-based testing, exhaustive checking, conformance and snapshots

One engine for four questions about a stateful thing: does its model ever break an invariant (and if
so, what is the shortest run that breaks it), does every run that lasts forever keep its liveness
law (and if not, which cycle starves it), does the real code still do what the model says (on every
reachable edge), and when a random walk finds a bug, what is the smallest tape that still fails the
same way. Everything shares one `FailureId`, one `std.Tape`, one `bt1_` replay token and one
`Proof<A>` verdict — with zero extra keywords.

## The one vocabulary

`model.blood` states it, and every driver reads it:

- `Model<S, A>`: `init` (the initial states), `actions` (the actions legal in a state), `step` (the
  state one action leads to, or `None`) and `check` (the safety invariants a state breaks). `out`
  and `broken` are the caller's buffers, cleared and reused, so a walk allocates nothing per state.
- `Symmetric<S>`: `canonical`, opted into. `explore_folded`, `check_liveness_folded` and
  `verify_temporal_folded` take it; a model without symmetry writes nothing.
- `Named<A>`: the one name an action goes by in a failure id and a witness.
- `Sut<S, A, O>`: the real thing under test — `reset`, `apply` (one legal action, failing
  `Refused`), `observe` (the state it is in) — bound to the very same model.
- `Temporal<S, A, P, K>`: what every run that lasts forever must keep. `holds` reads the model's own
  predicate enum `P` in a state; `properties` states the `Property<P>` list (`Eventually` `<>P`,
  `AlwaysEventually` `[]<>P`, `EventuallyAlways` `<>[]P`, `LeadsTo` `P ~> Q`; state `[]P` safety
  invariants in `Model.check` and check them with `explore`) and the `Fairness<K>` laws
  (`Weak`/`Strong` over the model's law enum).
- `Statechart` (`statechart.blood`, `mermaid.blood`, `model_judge.blood`, `trace.blood`):
  `@derive(verify.Statechart)` projects an `enum` (or a `struct` carrying a `verify.Statechart`
  phase field or `@verify.Statechart(phase: true)`) onto control-state nodes via `@deriver` +
  `quote`, paired with Mermaid `stateDiagram-v2` rendering, `ModelJudge`, and `bt1_` counterexample
  trace tables without collapsing `Bounded` or `Sampled` verdicts into `Proved`.
- `Proof<A>`: `Proved` (every distinct state, edge and component checked), `Bounded` (a cap or a
  depth stopped the walk: never a proof), `Sampled` (random trials all passed: evidence, never a
  proof), `Violated` with a `Witness` (`Safety`, `Deadlock`, `Lasso`, `Edge` or a shrunk
  `Tape`), or `Unknown` and why.

## The drivers

- `space.blood`: `explore` walks every reachable state breadth first. Concrete states live in an
  `Arena<StateId, S>`, indexed by `std.Map<S, StateId>` over canonical keys with arrival links
  (`Arrival`) for shortest counterexample traces. `explore_folded` runs a single strict concrete
  BFS certifying `Symmetric.canonical` idempotence, concrete and canonical invariant preservation,
  and 1-step canonical-successor multiset equivalence (bisimulation) up to `cfg.max_states` and
  `SYM_CONCRETE_LIMIT = 32768` reachable concrete states — returning `Proof.Unknown` when that
  concrete limit blocks admission, and counting any off-graph canonical images checked against
  `cfg.max_states`.
- `liveness.blood`: `check_liveness` decides `<>P` (`Eventually`), `[]<>P` (`AlwaysEventually`),
  `<>[]P` (`EventuallyAlways`) and `P ~> Q` (`LeadsTo`) over a finished `Space` under typed
  `Fairness<K>` (`Weak`/`Strong` over the model's own law enum) with an iterative Tarjan walk on a
  one-pass `Csr<A>` graph. For `[]P` safety invariants, use `Model.check` with `explore`. A folded
  space's cycle is replayed on concrete states before it is called a counterexample, and a folded
  walk is never `Proved`.
- `conform.blood`: `conform_edges` replays every reachable `(s, a, s')` edge (and offered illegal
  actions) against a `Sut`, asserting the code's observed state matches the model's successor.
  `conform_refines` explores every reachable concrete `(Snapshot, observe)` realization via BFS
  with one `reset`, verifies both legal edges (with optional stuttering) and refusal of illegal
  actions (`Model.step == None` -> `verify.Refused`), and returns `Unknown` if concrete realizations
  exceed the per-state cap (`64`) or total concrete-state cap (`max(16 * states, 4096)`) instead of
  claiming `Proved`.
- `linear.blood`: `linearizable` decides whether concurrent `Call<A>`s could have run one at a
  time in an order allowed by real time and per-client program order (including tied timestamps),
  supporting Porcupine `:info` indeterminate calls (`Call.indeterminate` / `indeterminate: true`,
  which may linearize at any time `>= invoke_t` or not at all) and rejecting malformed completed
  calls (`return_t < invoke_t`) — Wing and Gong's search with Lowe's memo over coupled key
  components (`coupled_components`: independent keys stay singletons, while keys linked by
  per-client program order not already implied by strict real time are checked jointly), under a
  `LinearCfg` budget, formatting violations as bounded ASCII swimlanes (replay tokens with
  `HistoryJudge.of_coupled` so coupled multi-key components match `linearizable`).
- `reach.blood`: zero-ambient-state Antithesis-style reachability tracking (`ReachTracker`,
  `always`, `always_or_unreachable`, `sometimes`, `reachable`, `unreachable`), guidance watermarks
  (`maximize`, `minimize`), and Groce swarm testing masks (`SwarmMask`, `swarm_mask`,
  `swarm_fault_mask`). `always` fails immediately on false and rejects vacuous 0-hit passes on
  `assert_all`; `sometimes` / `reachable` fail at campaign end if never satisfied.
- `run.blood` + `shrink.blood`: the tape campaign. Supports both nominal `Judge` drivers
  (`sweep`, `campaign`) and ergonomic closure-based `simulate` / `simulate_with` / `replay_simulate`
  over raw `std.Tape` + `ReachTracker`, ShortLex-shrinking failures to minimal `bt1_` tokens while
  harvesting secondary bugs. Both use `shrink_fixpoint` for identity locking, drift retries and
  witness adoption. It pulls from the same `verify.ShrinkCursor` as `verify.pbt`: marked span
  deletion, ddmin chunks (frames for `Judge`, draws for tapes), zero, halve, swap and boundary
  scan. The cursor charges each candidate and each strict retry against one replay budget.
  `RunConfig.max_steps` and `StatefulTape` accept the full `0..=std.u64.MAX` range (`0` plans
  initial-state-only trials).
- `mermaid.blood`: `enum_statechart` renders declared `@verify.Statechart(initial, terminal, label, to, via)`
  structure; `render_statechart` and `statechart_of_verdict` project an explored `Space` onto the
  derived control nodes, annotating unreachable variants only on `Proved` spaces (`unvisited within bound`
  on `Bounded` spaces, `not reached before stop` on other partial walks).
- `model_judge.blood`: `ModelJudge` drives any `Model + Named` over `StatefulTape` for `campaign` / `sweep`.
- `trace.blood`: `format_bt1_trace`, `format_verdict_trace` and `format_campaign_trace` replay
  and format shrunk `bt1_` and graph witnesses step by step.
- `break_gate.blood`: fail-first mutation gates (`verify_breaks`, `verify_breaks_id`,
  `verify_all_break`, `assert_breaks`, `assert_breaks_id`). A check you have never seen fail proves
  nothing: every `Proved`, `Bounded`, `Sampled` or `Unknown` verdict against a broken mutant is
  flagged `BreakVerdict.Survived`. `verify_breaks(mutant, proof)` checks a planted bug;
  `verify_breaks_id(mutant, want_op, want_kind, proof)` also pins the caught `FailureId` (`""`
  for `want_op` or `Option.None` for `want_kind: Option<FailureKind>` leaves a field free, keeping
  built-in variants distinct from `FailureKind.Custom`); `verify_all_break(checks)` rejects an
  empty list and fails on the first
  survivor; `assert_breaks` / `assert_breaks_id` trap under `std.test.Asserts`.
  `render_break_verdict` formats a verdict with its `blood test --replay` token when present.
  `pkg/verify/break_gate_tests.blood` covers these helpers.

## Property testing: `verify.pbt`

`pbt.blood` runs a property over seeded random values and, when one fails,
walk the choices that produced it down to the smallest tape that still fails — through the very
same `ShrinkCursor`, never a second shrinker:

```blood
verify.pbt.Opts { seed: u64, trials: u64, shrink_replays: u64 }   // seed and cost are printed

verify.pbt.check<T: std.Show>(name, cfg, gen, prop) -> verify.pbt.Verdict { Pass, Fail { witness } }
verify.pbt.assert_check<T: std.Show>(name, cfg, gen, prop)        // needs the test's Asserts
verify.pbt.replay<T: std.Show>(token, gen, prop) -> Replayed { Fails, Passes, Refused }
verify.pbt.assume(mut t, cond)                                    // discard trial when false
verify.pbt.witness_report(w) -> str
```

A generator draws every choice from one `std.Tape` using `std.Draw` / `std.draw` (`std/draw.blood`);
choice `0` is always the simplest value, and a collection marks each element's draws as a
`std.tape.Span`, so a shrink can drop one element in a single replay. Any generator composed from
the primitives shrinks with no extra code.

| Generator | Draws |
|---|---|
| `std.Draw.draw<T>(mut t)` | any `bool`, integer, `str`, `Option<T>`, `Vec<T>`, array, tuple, or `@derive(std.Draw)` type |
| `t.uint_span(lo, hi)`, `t.int_span(lo, hi)` | an integer in `lo..=hi` |
| `t.pick(n)` | one of `n` choices in `0..n` |
| `std.draw.bytes(mut t, max)`, `ascii_str`, `utf8_str` | a `Vec<u8>` or string of length `0..=max` |
| `std.draw.vec_of<T>(mut t, max, elem)` | a `Vec<T>` of `0..=max` elements drawn with `elem` |
| `std.draw.signed_i64(mut t)` | full-range `i64` as sign then magnitude (halves toward zero) |
| `verify.pbt.assume(mut t, cond)` | discard the trial as rejected when `cond` is false |

```blood
test "a map matches its association-list model" {
    verify.pbt.assert_check("map_model", verify.pbt.Opts { seed: 1, trials: 256, shrink_replays: 512 },
        |mut t: std.Tape| -> Vec<Op> { ops(mut t, 48) },
        |ops: Vec<Op>| -> bool { matches_alist(ops) });
}
```

`check` and `replay` are thin: the trial loop, the shrink and the strict replay are
`verify.pbt.search` and `verify.pbt.rerun`. Both are inlined over the closure-free
`verify.pbt.Trials` (fresh trial tapes, then shrink candidates, one at a time), so any driver
hands them one closure literal that calls its own `gen` and judge.

## Differential testing: `verify.compare`

`compare.blood` is `verify.pbt` with a judge of two functions: `fast` (the code under test) and
`oracle` (the slow, obviously right twin) answer every drawn input, and the first input they
disagree on is shrunk on its tape — same `Opts`, generators, shrink and `bt1_` token as `pbt`:

```blood
verify.compare.check<I: std.Show, O: std.Eq + std.Show>(name, cfg, gen, fast, oracle)
    -> verify.compare.Verdict { Same { trials, rejected }, Diverged { divergence } }
verify.compare.assert_same<I, O>(name, cfg, gen, fast, oracle)   // needs the test's Asserts
verify.compare.replay<I, O>(token, gen, fast, oracle) -> Replayed { Diverges, Agrees, Refused }
verify.compare.report(divergence) -> str        // input, both answers, seed, shrink cost, token
verify.compare.proof(verdict) -> verify.Proof   // Same is Sampled, Diverged is Violated
```

A fallible pair is compared as values: return `Result<T, E>` from both sides and a swallowed
error is a divergence. `proof` puts the verdict in the one lattice, so a planted bug is gated
with `verify.assert_breaks_id(mutant, "compare", Option.Some(verify.FailureKind.DiffDiverge), proof)`, and a twin that agrees
everywhere is `Sampled` — evidence, never a proof. A seeded test (`(seed: u64)`) passes its seed
as `Opts.seed`, so `blood test --seeds` sweeps whole campaigns:

```blood
test "the fast max agrees with the obvious one" (seed: u64) {
    verify.compare.assert_same<Vec<u64>, u64>("max", verify.pbt.Opts { seed, trials: 32, shrink_replays: 512 },
        |mut t: std.Tape| -> Vec<u64> { values(mut t) },
        |xs: Vec<u64>| -> u64 { max_fast(xs) },
        |xs: Vec<u64>| -> u64 { max_oracle(xs) });
}
// compare: skips_last diverged at trial 1 of 128: smallest diverging input found [1]: fast 0, oracle 1
//   (2 draws, … shrink replays); seed 11; replay bt1_…
```

## Snapshot testing: `verify.snapshot`

`snapshot.blood` compares golden text — diagnostics, IR, JSON, CLI output — after one
idempotent normalization (each run of `\r` before a `\n` is dropped; a `\r` inside a line or at
the very end stays), and reports a mismatch as the first differing line plus
`diff.format_unified`'s patch (`@@` hunks, three lines of context, `\ No newline at end of file`
where it applies):

```blood
verify.snapshot.check(expected, actual) -> Option<verify.snapshot.Diff { line, expected_lines, actual_lines, text }>
verify.snapshot.assert_inline(name, expected, actual)   // pure: needs only the test's Asserts
verify.snapshot.check_file(path, actual, update) -> Golden { Matches, Differs { diff }, Missing, Written }
verify.snapshot.assert_file(path, actual)               // needs std.sys.Fs and std.sys.Env
```

The core is pure, so an inline snapshot keeps a `needs {}` test pure and its verdict cacheable.
File snapshots go through `std.sys.Fs` (a test can `provide { std.sys.MemFs }`) and are written
only when asked: `check_file`'s `update` flag, or `BLOOD_UPDATE_SNAPSHOTS=1` for `assert_file`.
A plain `blood test` never rewrites a golden; a missing one fails and says how to write it.

## Production proofs & verified commands

`pkg/verify/segstore_spec_tests.blood` proves a standalone model of `SegStore`'s two-tier
WAL/pack/manifest crash-recovery and generation-fencing protocol purely (`needs {}`,
`TestTier.Pure`, not linked directly against `compiler/store_v2/`):

1. Exhaustive BFS safety (`explore` -> `Proof.Proved`) across concurrent writer handles,
   `Unsynced` vs `Stable` WAL flushes, failed-flush rollback, torn-tail quarantine, three-step
   `.pack` -> `.bmt` -> `pack.wal` `gen + 1` sealing, orphan `.pack` sweep, and power-loss crash recovery.
2. Temporal liveness (`verify_temporal` -> `Proof.Proved`) under weak fairness of crash recovery
   and sealing.
3. Byte-framed SUT refinement (`conform_refines` -> `Proof.Proved`) against an independent
   `pack.wal` / `.pack` / `.bmt` byte-array implementation with `Snapshot` save/restore.
4. Multi-client linearizability (`linearizable` -> `Proof.Proved` + 1,024-seed `blood test --seeds` sweep),
   `@derive(verify.Statechart)` Mermaid + `bt1_` trace rendering, and 4 fail-first protocol mutants
   caught by `verify_all_break`.

```sh
# Cold run checks and executes all 5 SegStore proof tests, remembering each cacheable pass in $db/k2-verdicts:
$ blood test pkg/verify/segstore_spec_tests.blood
pass verify.segstore_spec.SegStore concurrent multi-client WAL/pack/crash history linearizes, and stale/phantom reads break linearizability
pass verify.segstore_spec.SegStore fail-first mutation gate: all 4 protocol bugs (stale gen, overwrite, flush leak, orphan pack) are caught
pass verify.segstore_spec.SegStore seeded concurrent WAL/pack/crash schedule linearizes on every seed
pass verify.segstore_spec.SegStore truth protocol: exhaustive BFS safety, LTL liveness, byte-framed SUT refinement, and statechart proof
pass verify.segstore_spec.r6v19 segstore promotes unsynced put at seal time after intervening zero read and skips ReloadHandle self-loop on empty post-seal WAL
tests: 5 passed, 0 failed, 0 crashed, 0 timed out, 0 refused

# Warm re-run on an unchanged cone replays the remembered passes:
$ blood test pkg/verify/segstore_spec_tests.blood
tests: 5 passed, 0 failed, 0 crashed, 0 timed out, 0 refused

# 1,024-seed deterministic simulation sweep:
$ blood test --seeds 0:1024 pkg/verify/segstore_spec_tests.blood
sim verify.segstore_spec.SegStore seeded concurrent WAL/pack/crash schedule linearizes on every seed: 1024 seeds clean on native

# Statechart derive + fail-first break gate suites (25 + 3 tests):
$ blood test pkg/verify/statechart_tests.blood pkg/verify/break_gate_tests.blood
tests: 28 passed, 0 failed, 0 crashed, 0 timed out, 0 refused
```

## Rules

- One choice tape: `std.Tape`, never a second RNG or shrinking stack — `pbt` and `compare` share
  one trial loop (`verify.pbt.search`), and every driver shrinks through `verify.ShrinkCursor`.
- A golden is rewritten only when asked (`BLOOD_UPDATE_SNAPSHOTS=1` or `update: true`).
- A verdict that stopped early says so; only `Proved` is a proof, for a liveness check or a
  statechart diagram as much as a safety one — a `Space` from a walk that hit a cap makes
  `check_liveness` answer `Unknown` and `render_statechart` emit a `BOUNDED (<why>): <n> states, depth <d> — not a proof` note.
- Pair every production specification with a library-level fail-first mutant check
  (`verify.assert_breaks`, `verify.assert_breaks_id`, or `verify.verify_breaks_id` folded through
  `verify.verify_all_break`).
- `verify_walks.blood` holds the toys the tests plant bugs in; one walk drives all of them.

## Cached proofs

A cacheable (not `TestTier.HostEffectful`), fiber-free `verify` proof test that passes on its default
case span is remembered in `$db/k2-verdicts` (`compiler/drive/test_plan_k2_verdicts.blood`), keyed by
the compiler image and stage ids, the target, the request policy, every `BLOOD_*` setting
that can shape a run, the package's native link inputs and the test's transitive cone digest.
Unrelated edits elsewhere in the workspace leave the proof cone untouched and replay the pass;
failures are never kept, and `BLOOD_NO_VERDICT_CACHE=1` re-executes. A `Sut` that touches the clock
or file system (such as a host-filesystem conformance test under `compiler/store_v2/`) is
classified `HostEffectful`, so its pass
is never cached.

## Not built yet

- The 8-core sharded state-space walk and `Arrival64`.
