# Synthetic bank data for cost: design

A generator of realistic households' finances with full ground truth, rendered as messy bank feeds that cost imports. The output is the golden dataset for evals of payee naming, categorization, transfers and refunds (`docs/decisions-pending.md`: history-only payees and categories, refund-month rule, transfers only between tracked accounts).

Evidence for the noise model: `research/data/messiness.md` (with rates and sources), `research/data/datasets.md`, and James's measured data in `research/payees/monet-today.md` and `research/transfers/topics/data-*.md`.

## Pipeline

```
smart model (Opus 5.5)                 deterministic, seeded code (gen/, Bun + TypeScript)             Rust (validate/)
persona.json ─┐                                                                                       
month-01..06 ─┴─> expand ──> truth/ledger.json ──> render (noise, bank styles, syncs) ──> feed/ + labels.jsonl ──> validate.json
                 (recurring, card payments,                                                    └──> view/ (CSV per account + index.html)
                  interest, refunds, splits)
```

1. **Write** (model, the only paid step): one *persona* call, then one *month* call per month (in parallel, each given the persona). The model writes life, not bank text noise: people, accounts, merchants (true name, category and the merchant's own descriptor parts), recurring series, income, planned transfers, and each month's discretionary purchases, one-off transfers, refunds and events. Raw model output is saved under `truth/model/` so everything downstream is free to re-run.
2. **Expand** (`gen/src/expand.ts`, pure): turns the model's plan into the true ledger: recurring series with day drift and price changes, payroll, card statements and their payments, card interest when not paid in full, savings interest, cash-back redemptions, mortgage payments split into principal (transfer to the loan account), interest and escrow, FX fees, refunds linked to purchases. Output `truth/ledger.json`: true transactions with ids, true payee, category, splits, transfer pairs, refund links, series ids, and true running balances per account.
3. **Render** (`gen/src/render/`, pure given a seed): each tracked account is rendered in its bank's style into the rows the bank would show, applying the noise checklist (below). It then simulates **syncs**: on each sync day every account reports the rows its bank shows in a look-back window, as cost `ImportBatch` JSON, with `pending_ids`. Every rendered row gets a label.
4. **Validate** (`validate/`, Rust, uses cost's crates as path dependencies, no change to cost): replays every sync into a scratch SQLite cost ledger, runs cost's transfer matcher, and checks the dataset (below).
5. **View** (`gen/src/view.ts`): a CSV per account of raw bank rows next to the truth columns, and an `index.html` summary.

Everything after step 1 is reproducible: `bun gen/src/cli.ts render datasets/synthetic/<id> --seed N` rebuilds `truth/ledger.json`, `feed/`, `labels.jsonl` and `view/` byte-for-byte.

## Conventions

- **Money**: integer minor units (cents). **Dates**: `YYYY-MM-DD`. One currency (USD); foreign purchases carry the original currency only as text.
- **Signs**: every amount in the truth ledger and the feed is from the **account's ledger view**, cost's convention: money into an asset account is positive, out is negative; on a credit card or loan (liability) a charge is negative and a payment or refund positive. Bank CSVs with other sign conventions are only an optional rendering (`feed/csv/`); the ImportBatch always uses cost's sign.
- **Ids**: truth transaction ids `t-<month>-<n>` (model-planned) or `x-<kind>-<n>` (expanded); merchants `m-...`; accounts `a-...`. All derived, no randomness outside the seeded PRNG (`gen/src/rng.ts`, splitmix/xoshiro, one stream per (seed, account, purpose)) so adding a noise type doesn't reshuffle the others.
- **Horizon**: the sample covers 2026-06-01..2026-11-30 (6 months). Syncs run to 2026-12-07 so late postings and refunds arrive.

## Ground truth (layer a)

### Categories

A fixed default set (`gen/src/categories.ts`), each `{ id, name, kind: expense|income, description }`; a persona may add up to 3 of its own. Descriptions are written the way James would write them, since cost's AI picks categories from their descriptions. Income includes `refunds` ("Refunds of purchases made in an earlier month") so the refund-month rule has a home.

Expense: groceries, dining (restaurants, bars, cafes sit-down), coffee, food-delivery, gas, rideshare-transit, auto (maintenance, registration, parking, tolls), auto-insurance, rent, mortgage-interest, home (maintenance, furniture, hardware), utilities, internet-phone, subscriptions (streaming, software, memberships), shopping (general merchandise, online marketplaces), clothing, electronics, household (supplies, cleaning, toiletries bought at big-box), health (doctors, dental, vision), pharmacy, fitness, personal-care, kids (childcare, activities, school, toys), education, pets, travel (flights, hotels, car rental), entertainment, gifts-donations, fees (bank and card fees), interest-charges, taxes, insurance (life, renters, umbrella), cash (ATM withdrawals and cash spent), escrow (property tax and insurance through the mortgage escrow; label only), misc.

Income: salary, interest-income, refunds, rewards (cash back, statement credits), reimbursements, gifts-received, tax-refund, other-income.

### Accounts

`{ id, name, kind, institution, bank_style, last4, owner, tracked, opening_balance, ... }`. Kinds: `checking`, `savings`, `credit_card`, `kid_checking` (or kid debit: Greenlight, Chase First), `mortgage`, `auto_loan`, `student_loan`, `brokerage`, `hsa`, `p2p` (Venmo/Cash App/PayPal balance). Assets: checking, savings, kid_checking, brokerage, hsa, p2p; liabilities: credit_card and loans. `tracked: false` accounts (Venmo, a spouse's own card, an employer 401k) are never rendered; money to or from them is ordinary spending/income with a category, never a transfer (James, 2026-12-06). Brokerage and loan accounts are tracked as balance-only feeds: the bank shows the contribution/payment rows, not holdings.

### True transaction

```ts
TrueTxn {
  id; account; date /* when it happened (card swipe, ACH initiation) */; amount /* account ledger sign */;
  kind: purchase | refund | income | transfer | card_payment | loan_payment | fee | interest | rewards | atm | check | p2p | tax | adjustment;
  merchant?: MerchantId;        // who the money went to or came from (null for internal transfers)
  payee: string | null;         // the TRUE payee label as a person would name it ("Trader Joe's", "Netflix", "Acme Corp payroll"); null for internal transfers
  category: CategoryId | null;  // null when the whole amount is a transfer
  splits?: { category?: CategoryId; transfer?: TransferId; amount }[];  // sum = amount (mortgage: principal transfer + interest + escrow)
  transfer?: { id: TransferId; counterpart: TxnId };   // both legs are TrueTxns on tracked accounts; legs sum to zero
  refund_of?: TxnId;            // refunds link to a real earlier purchase at the same merchant, |refund| <= |purchase|
  series?: SeriesId;            // recurring series (subscriptions, payroll, bills)
  person?: PersonId; memo?: string;
  foreign?: { currency; amount_minor };   // original amount; FX fee is its own TrueTxn (kind fee) when the card charges one
  pending_behavior: none | tip | fuel | hotel | rental | adjust | drop;  // how the authorization differs from the final
  rail: card | ach | wire | zelle | check | p2p | internal | atm | fee | interest;
}
```

Refund categories follow James's rule: same calendar month as the original → the original's category; later month → `refunds` (an income category). The label keeps `refund_of` either way. Transfers: a TrueTxn pair with opposite amounts on two tracked accounts, dates may differ by the rail's lag (the money leaves checking Monday, lands in savings Tuesday). Card payments are transfers (checking ↔ card). Kid accounts are tracked, so allowances are transfers.

### What the model writes (`gen/src/schema.ts`, JSON Schema for `llm({schema})`)

**Persona call** → `PersonaDoc`: summary; city/state; people (adults, teens, kids, ages, occupations); accounts (with institutions and `bank_style`); 40–90 merchants, each `{ id, name, category, rail, descriptor: { processor, dba, store?, city?, state?, phone?, url?, country? }, pending_behavior, typical_amount }` (the descriptor parts are what the merchant's acquirer sends: `processor` is the payment facilitator prefix, `dba` the merchant's own short name as it registered it, often abbreviated or a legal name: "TRADER JOE S #552", "SQ *BLUE BOTTLE COFFE", "WM SUPERCENTER #1234"); income streams; recurring series with price changes and variable amounts; planned transfers (savings sweeps, allowances, brokerage contributions, card autopay policy per card: full/minimum/fixed); a storyline of events per month (a trip abroad, a returned purchase, a new subscription, a raise, a car repair, a birthday).
**Month call** (×6, parallel) → `MonthDoc`: new merchants for the month, discretionary purchases (date, merchant, account, person, amount, tip, splits, foreign currency, refund plan `{ days_after, amount, reason }`, dispute), one-off incomes and transfers (incl. to untracked Venmo, Zelle to people, checks, ATM).

Prompts ask for realistic volumes (from research: card swipes per household-month, BLS spending shares), for messy human behavior (forgotten subscriptions, splitting dinners on Venmo, Costco runs split groceries/household), and for amounts typical for the city. The model never writes bank noise; expansion never invents spending.

### Expansion rules (code)

- Recurring: day drift ±0–2 days, weekend roll for ACH bills, price change on the given date, utilities vary (lognormal around the mean), annual renewals in their month.
- Payroll: biweekly Fridays or semimonthly 15th/last (previous business day), deposit may land early (style).
- Cards: statement closes on `statement_day`; payment due 25 days later; autopay `full` pays the statement balance, `minimum` max(35, 1%+interest), `fixed` an amount; interest charged on carried balances (APR/12 on average daily balance, simplified); cash-back redemption as a statement credit some months.
- Savings: monthly interest on the last day (APY/12 × balance). Loans (mortgage, auto, student; terms in the account's `mortgage` field): one payment from checking, split into principal (transfer to the mortgage account), interest (category mortgage-interest) and escrow (category escrow); the mortgage feed shows a principal-only credit row.
- Refunds: placed `days_after` the purchase (may cross months; past the horizon they're dropped); dispute → provisional credit, then resolved (stays, or is reversed with a re-debit).
- FX: purchases with `foreign` on a card with an FX fee get a separate 3% fee TrueTxn the same day (style may instead fold it into the amount, labelled).
- True balances are computed per account per day; the ledger is internally consistent before any noise.

## Bank feed (layer b)

### Bank styles (`gen/src/render/styles/*.ts`)

A style is data plus small functions: `chase`, `boa`, `wells`, `citi`, `capone`, `amex`, `discover`, `apple`, `ally`, `schwab`, `usaa`, `credit_union`, `greenlight`, `mortgage_servicer`. Each defines: how a card purchase, ACH, Zelle, internal transfer, check, ATM, fee, interest, card payment and refund read (templates, e.g. Wells "PURCHASE AUTHORIZED ON 06/12 SQ *BLUE BOTTLE COFFE San Francisco CA S386163... CARD 4821"; Chase card "SQ *BLUE BOTTLE COFFEE"; Amex "BLUE BOTTLE COFFEE SAN FRANCISCO CA"); the descriptor length limit and casing; how pending text differs from posted; posting-lag distributions per rail; the external-id style (`stable`, `fitid_unstable`: id changes between pending and posted or between syncs, `derived`: the importer has no ids and hashes date+amount+text, so two identical same-day purchases collide unless numbered); the sync look-back window; whether pending rows exist at all (many CSV-only banks show none); optional CSV layout and sign convention for `feed/csv/`.

### Noise checklist (`gen/src/render/noise.ts`)

Every noise is a named, seeded function with a target rate in `gen/targets.json`; types whose rate is set by the bank styles or the data (wrappers, truncation, ACH/P2P/check text, post lag, transfer date gaps, pending availability) carry `judged: false` and are reported, not judged (rates from `research/data/messiness.md`; where research found no number, a documented guess marked `guess`). Each application is recorded on the row's label (`noise: [{ type, detail }]`), so rates are measurable and evals can be sliced by noise.

| type | what it does |
|---|---|
| `processor_prefix` | SQ *, TST*, CLV*, PAYPAL *, PP*, DD *, UBER *, AMZN Mktp US*<id>, APPLE.COM/BILL, GOOGLE *, Stripe soft descriptors |
| `store_number` | #1234, T-1234, STORE 0423 appended or embedded |
| `location_suffix` | city/state, sometimes the phone number or URL instead of the city (card-not-present) |
| `truncation` | cut to the style's limit (22/25/32 chars), mid-word |
| `case_spacing` | uppercase, doubled spaces, dropped apostrophes ("TRADER JOE S") |
| `bank_wrapper` | the bank's own text around it ("PURCHASE AUTHORIZED ON", "POS DEBIT", "CHECKCARD 0612", "ACH DEBIT", "ORIG CO NAME:...") |
| `reference_ids` | random-looking reference numbers, auth codes, card last 4, "WEB ID", "PPD ID", Zelle confirmation |
| `alias_variant` | the same merchant under a different descriptor (legal name vs DBA, a second processor, Amazon's many forms) |
| `pending_text_change` | pending row text differs from posted (shorter, different prefix, no location) |
| `pending_amount_change` | tip added, fuel hold ($1/$100/$175) → final, hotel/rental hold → final, ride adjustment |
| `dropped_hold` | a pending authorization that never posts (released hold, duplicate auth) and disappears from `pending_ids` |
| `pending_never_listed` | a posted row with no pending predecessor (style has no pendings or very quick posting) |
| `post_lag` | posted date = transaction date + per-rail lag, weekend/holiday roll |
| `duplicate_row` | the same transaction reported twice (bank glitch or overlapping export) with a different id |
| `id_change` | the external id changes between syncs (unstable FITID) so cost sees a new row |
| `id_missing` | the style has no ids; the importer derives them; identical same-day rows get `-2` suffixes |
| `transfer_date_gap` | transfer legs post on different days (per rail); the *amount* never differs (an invariant, checked by render tests and the validator) |
| `refund_text` | refunds show the purchase descriptor, a "RETURN"/"CREDIT" variant or a different processor's text |
| `fx_text` | foreign purchases: foreign city/country code, currency amount in notes, separate or folded FX fee |
| `p2p_text` | Zelle/Venmo/Cash App text with counterparty name variants (full name, first name, phone/email masked) |
| `check_text` | "CHECK 1043" with no payee |
| `ach_text` | ACH company name/entry description variants (payroll "DIRECT DEP", "PAYROLL", employer legal name, ADP/Gusto) |

### Syncs and ImportBatch

- Each account syncs on a schedule from its style (daily for aggregator-like styles, every 3–7 days for CSV-like ones); each sync's batch lists the rows visible that day in the look-back window (pending rows while pending, posted rows once posted) with `pending_ids` for styles that report pendings. Posted rows that replace a pending one set `replaces_pending` when the style links them (Plaid-like `pending_transaction_id`), otherwise nothing links them and cost must cope (labelled `pending_unlinked`).
- One sync day's batches for all accounts are written as one ImportBatch per (importer, day): `feed/syncs/NNNN-YYYY-MM-DD-<importer>.json` (importer = the institution's id, e.g. `chase`, so several accounts of one bank share an importer). Replaying them in filename order is the realistic import.
- `feed/accounts/<account>.json`: a one-shot ImportBatch with the account's final state (all posted rows, plus still-pending ones), for quick imports.
- `feed/csv/<account>.csv` (optional): the bank's own CSV layout and sign convention.
- `raw` on each row carries what the bank would carry (e.g. Plaid-like fields, OFX TRNTYPE, a check number) but **never** truth (no true payee or category in the feed).

### Labels (`labels.jsonl`, one line per rendered row version)

```json
{ "importer": "chase", "account": "chase-checking-4821", "external_id": "...", "sync": "2026-06-14",
  "row": { "date": "...", "payee": "...", "amount": -1234, "pending": true },
  "truth": { "txn": "t-06-017", "account": "a-chk", "date": "2026-06-12", "amount": -1234, "kind": "purchase",
             "payee": "Blue Bottle Coffee", "category": "coffee", "splits": null,
             "transfer": null, "refund_of": null, "series": null },
  "status": "pending | posted | dropped_hold | duplicate | id_changed",
  "noise": [{ "type": "processor_prefix", "detail": "SQ *" }, { "type": "truncation", "detail": "25" }] }
```

`labels/by-txn.json` maps each truth txn to its rendered rows (pending, posted, duplicates), so evals score per ledger transaction, not per row version.

## Validation (`validate/`, writes `validate.json`; a dataset that fails is not published)

1. **Imports cleanly**: every sync batch imports into a fresh SQLite cost ledger (`SqliteStore` in a temp dir) without rejection, in order; re-importing all of them changes nothing (idempotent).
2. **Ledger matches truth**: every truth txn on a tracked account appears exactly once as a live ledger transaction, except labelled `duplicate_row`/`id_change` extras; dropped holds end voided; nothing is left pending past its posting; per-account final balances = truth balances + the labelled duplicate extras.
3. **Truth is consistent**: transfer pairs sum to zero and both legs are on tracked accounts; refunds point at an earlier purchase at the same merchant with |refund| ≤ |purchase|; splits sum to their transaction; every category id exists; true balances never break a card's limit or go far below zero.
4. **Noise rates** are within tolerance of `targets.json` (per noise type, with counts), and every row has a label and every label a row.
5. **Matcher smoke eval** (information, not pass/fail): cost's `match_transfers` on the imported ledger vs truth transfer pairs: linked correct / wrong / proposed / missed.

## Layout

```
datasets/synthetic/
  DESIGN.md                this file
  gen/                     Bun + TypeScript: schema, expand, render, noise, styles, syncs, labels, view, cli
  validate/                Rust binary (own [workspace]); path deps on ../../../crates/*
  prompts/                 persona.md, month.md (system + user templates for the smart model)
  manifest.json            one entry per dataset: id, seed, model, months, accounts, rows, cost, validation status
  <id>/
    truth/model/persona.json, month-2026-06.json, ...    raw model output (+ usage)
    truth/ledger.json                                    expanded truth (txns, balances, series)
    feed/syncs/*.json  feed/accounts/*.json  feed/csv/*.csv
    labels.jsonl  labels/by-txn.json
    validate.json
    view/index.html  view/<account>.csv
```

## Scaling

`gen/src/scale.ts` (step 4, after James OKs the sample): N personas in parallel, each its own job (persona then months), varied by a persona brief drawn from a seeded mix (region, household shape, income band, banks, habits) so households differ; a budget cap in dollars stops new households once reached; each finished household is expanded, rendered, validated and added to `manifest.json` with its model cost; report cost per household-month.

## Testing

Unit tests for the small rules (descriptor assembly per style, truncation, business-day roll, card statement math). Tear properties (`@anomaly/tear/pbt`, local checkout `~/projects/tear`) for the invariants over generated personas: render is deterministic for a seed; every row has a label; posted rows per account sum to the truth delta plus labelled duplicates; transfer legs sum to zero; every pending row is in its batch's `pending_ids`; a posted row replaces at most one pending row; noise functions never change the truth fields of a label. The validator's cost import is the end-to-end check.
## Running it

```sh
cd datasets/synthetic/gen
bun src/llm-io.ts persona '<brief>'            # prompt + schema for the persona call (the model calls run from Code Mode llm(), see README)
bun src/cli.ts build ../hh-0001 --seed 1       # expand + render + labels + view (free, deterministic)
(cd ../validate && cargo run --release -- ../hh-0001)   # on a worker box; writes validate.json
bun src/cli.ts build ../hh-0001 --seed 1       # again, so the view shows the validation
bun src/site.ts                                # site/ served at https://jamesbox.exe.xyz/cost-data/
```
