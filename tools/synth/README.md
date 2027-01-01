# radiant-synth

Standalone Blood `v0.0.21` port of Cost's deterministic synthetic household
generator, bank-feed renderer, pattern planter, and dataset validator. Kept as
its own package under `tools/synth/` (outside `workspace.blood`) so it does not
add to `radiant-blood`'s main binary or compile RSS.

## Money & compatibility

- All Blood types use exact major-unit `decimal.Decimal` values (no `cents` or
  `_minor` field names; no `is_` prefix on struct boolean fields).
- Encoded JSON emits major-unit decimal strings formatted to 2 decimal places
  (e.g. `"-12.34"`).
- `decode_wire_amount` in `src/json_decode.blood` transparently reads both
  major-unit decimal strings and Cost's legacy integer-hundredths JSON numbers
  (plus `foreign.amount_minor`), so all 21 existing `hh-*` datasets load and
  validate directly.

## Build & test

```sh
cd tools/synth
blood check
blood test
blood build --dev -o radiant-synth
```

## CLI subcommands

```sh
radiant-synth expand <datasetDir> [--start YYYY-MM-DD] [--end YYYY-MM-DD]
radiant-synth render <datasetDir> [--out <dir>] [--seed N] [--sync-end YYYY-MM-DD] [--targets <targets.json>]
radiant-synth render-plaid <hh_dir> [--out <dir>] [--with-fx]
radiant-synth build <datasetDir> [--seed N] [--start D] [--end D] [--sync-end D] [--targets P]
radiant-synth validate <datasetDir> [--targets <targets.json>]
radiant-synth escrow-step --source <dir> --out <dir> [--seed N] [--from YYYY-MM-DD] [--delta 87.40] [--targets P]
radiant-synth plant all|<dir> [--root <dir>] [--seed N] [--targets P]
radiant-synth prompt brief [--seed N] [--count N]
radiant-synth prompt persona <brief> [--start-month YYYY-MM] [--months N] [--prompts-dir D] [--radiant-categories]
radiant-synth prompt month <persona.json> <YYYY-MM> [--prompts-dir D] [--radiant-categories]
radiant-synth aggregate [<rootDir>] [--targets P]
radiant-synth fix-balances <datasetDir>
radiant-synth fix-payees <datasetDir> [--fixes <payee-fixes.json>]
```

`render-plaid` writes per-institution 2-step Plaid `/accounts/get` +
`/transactions/sync` fixtures (`manifest.json` and `conn-<slug>.json`, defaulting
to `<hh_dir>/feed/plaid`) with Plaid sign conventions, PFCv2 codes, a 7-day
pending-to-posted cutoff, a dropped `$75.00` hold, and optional `--with-fx` (`EUR`).
## Skipped Cost-only items

- `gen/src/site.ts` and `gen/src/view.ts`: Cost's static HTML `cost-data` site
  and per-household HTML viewer. (`aggregate` produces `dataset-report.json` and
  `manifest.json`, and `validate` emits `validate.json` plus a text summary.)
- `validate/src/matcher.rs`: depended on Rust `cost-match`; Radiant's own
  `POST /transfers/match` validates transfer matching.
- `validate/src/import.rs` SQLite replay: replaced with a pure in-memory
  sync-replay ledger inside `src/validate.blood` checking `imports`,
  `idempotent`, and `ledger_matches_truth` (including `replaces_pending` and
  `pending_ids` voiding) with zero SQLite dependency.
- `gen/src/schema.ts` JSON-Schema emission for `llm-io.ts`: `prompt` emits
  `{ system, prompt }` JSON; basic persona sanity checks live in `check_persona`.