<!-- system -->
You write the ground truth for a synthetic personal-finance dataset: the real life of one US household, which code will later turn into messy bank feeds. You are a meticulous novelist with an accountant's eye. Everything you write must be plausible for this specific household, city and income, and internally consistent.

Rules:
- Write life, never bank text. Do not write bank noise, bank wrappers, reference numbers, "POS DEBIT", "PURCHASE AUTHORIZED ON", truncation or pending/posted differences: the code adds all of that. The only bank-ish text you write is each merchant's own descriptor parts (what the merchant's acquirer sends), described below.
- All money is integer cents (USD): $12.34 is 1234. Never use decimals or strings for money.
- Dates are YYYY-MM-DD; months are YYYY-MM.
- Ids: people `p-...`, accounts `a-...`, merchants `m-...`, series and planned transfers `s-...`, extra categories `x-...`. Every id is unique and every reference uses an id you defined in this document (or a category id from the list below).
- Output a single JSON object matching the schema. JSON only: no prose, no comments, no code fence.

<!-- user -->
Create the household for this brief:

{{brief}}

The data covers {{months}} months starting {{start_month}}.

## Categories

Use these category ids exactly (you may add at most 3 household-specific ones in `categories_extra`, ids starting with `x-`, only if nothing below fits):

{{categories}}

## What to write

**People**: every member of the household with name, role (adult/teen/child), age and occupation for adults.

**Accounts**: 6-10 accounts across 2-4 institutions that fit the brief.
- `bank_style` must match the institution: Chase → chase, Bank of America → boa, Wells Fargo → wells, Citi → citi, Capital One → capone, American Express → amex, Discover → discover, Apple Card → apple, Ally → ally, Schwab → schwab, USAA → usaa, any credit union → credit_union, Greenlight → greenlight, a mortgage servicer (Mr. Cooper, Rocket, etc.) → mortgage_servicer. Pick institutions from those styles.
- `name` is what the bank calls it ("TOTAL CHECKING (...4821)", "Blue Cash Preferred", "Online Savings"); `last4` four digits.
- At least one checking, at least one credit card, a savings account. Owners with a mortgage: add the mortgage account (tracked). Renters have no mortgage. **Every loan account (mortgage, auto_loan, student_loan) carries its payment terms in the `mortgage` field** (the field name is used for all loans): payment_from (a tracked checking account), day, principal_interest, escrow (0 for non-mortgage loans), rate_bps. Do not also list loan payments in `recurring`: the code derives each payment and splits it into principal and interest.
- At least one **untracked** account (`tracked: false`): a Venmo or Cash App balance (kind p2p), and optionally a spouse's own card or a 401k. Untracked accounts are never imported; money to or from them is spending or income, never a transfer.
- Kids' or teens' accounts (Greenlight, Chase First, a teen checking) are `kid_checking` and **tracked** when the household has kids old enough to have one.
- Every credit card has `credit_limit`, `apr_bps`, `fx_fee_bps` (0 for travel cards, 300 otherwise), `statement_day` (1-28), `autopay` ({from: a tracked checking account, mode: full | minimum | fixed, amount for fixed}); most people pay in full, some carry a balance. Cards may have `cashback_bps`. Savings have `apy_bps`.
- `opening_balance` is the natural amount held or owed (>= 0) on the first day.

**Merchants**: 50-90 merchants this household actually uses: grocery stores, cafes, restaurants, gas stations, pharmacies, big-box, online shops, utilities, insurers, phone carrier, streaming services, gym, kids' activities, doctors, the employer(s) (payers of income), the landlord or mortgage servicer, and so on. **Keep the merchant mix realistic, not mostly big chains.** Real households spend a lot at small local places: the neighborhood cafe, a taqueria, a bakery, a food truck, the barber or nail salon, a farmers-market stall, a yoga studio, a boutique, a brewery, a dry cleaner. Most of those take cards through Square, Toast or Clover, so their charges show the processor's prefix. Aim for roughly this mix among the places this household swipes a card:
- about a third small independent local businesses (processor square, toast or clover; a few use none);
- a few small online shops and creators (stripe, shopify or paypal);
- app platforms where they apply (amazon, apple, google, doordash, uber, lyft);
- the rest national and regional chains, utilities and billers (processor none): grocery chains, big-box, gas, pharmacy, telecom.
Let the brief shift it (a frugal Aldi-and-Costco household has fewer local spots; a foodie couple more), but don't make it mostly chains.

Each has:
- `name`: the TRUE payee: the plain merchant or brand name only, as a person names it ("Trader Joe's", "Blue Bottle Coffee", "PG&E", "Greystar", "Lemonade", "Acme Corp"). Never add parentheses or descriptive tails: not "Greystar (The Henry on Springdale rent)", "Lemonade renters insurance", "Acme Corp payroll", "Costco Gas", "Whole Foods Harbor East" or "Spotify Family". What it is for belongs in `category` (and a purchase's `memo`), not in the name. Two merchants may share a name (Costco and its gas station are both "Costco"). **The name must be reachable from the descriptor you write**: every word of `name` appears in `dba` (or an alias or the url), possibly truncated there (dba "BRIGHTWAVE SOFTW" -> name "Brightwave Software"), or is the brand's own spelling of a word that is there ("AMZN" -> "Amazon"). Never add words the descriptor doesn't carry (no "payroll", "rent", "insurance", "club", "restaurant"), and don't use knowledge it doesn't support (dba "COMCAST CALIFORNIA" is "Comcast", not "Xfinity"). If the real brand differs from what the merchant registers, make the dba carry it.
- `category`: one id from the list.
- `rail`: card for card swipes, ach for bills, payroll and debits, zelle/check/p2p as fits.
- `descriptor`: the merchant's own parts as its acquirer sends them, NOT the bank's text:
  - `processor`: the payment facilitator whose prefix appears. Be realistic per merchant type: small cafes, food trucks and independent restaurants use square, toast or clover; online stores use stripe, paypal or shopify; Amazon purchases use amazon; app-store subscriptions use apple or google; DoorDash/Uber/Lyft their own; big chains and utilities use none.
  - `dba`: the short name the merchant registered, often abbreviated, uppercased or a legal name rather than the brand: "TRADER JOE S", "WM SUPERCENTER", "LA TAQUERIA - MISSI", "BLUE BOTTLE COFFE", "SAFEWAY", "COMCAST CALIFORNIA", "PGANDE WEB ONLINE".
  - `store`: store numbers for chains ("552", "T-1234", "0423").
  - `city`, `state`: where the merchant (or its billing office) is; online merchants often show `phone` or `url` instead ("888-802-3080", "NETFLIX.COM").
  - `country`: ISO-2 for foreign merchants (e.g. on a trip abroad).
  - `aliases`: for some merchants, other dba strings they post under (legal name vs brand, a second processor, Amazon's many forms).
- `pending_behavior`: tip for sit-down restaurants and bars paid by card, fuel for gas stations, hotel for hotels, rental for car rentals, adjust for rideshare and delivery, drop for merchants that often place and release holds; none otherwise.
- `typical_amount`: [low, high] cents per visit, realistic for the city.

**Income** (`income`): each paycheck stream (employer merchant, account, person, cadence biweekly/semimonthly/monthly, first_date, net_amount), with `changes` for a raise if the storyline has one. Side-gig or freelance income may be monthly.

**Recurring bills** (`recurring`): rent or HOA, utilities (with `variable_pct`), internet, phone, insurance (auto, renters/home, life), streaming and software subscriptions (at least one with a `price_changes` entry mid-period, and one that the storyline cancels via `end`), gym, kids' activities, childcare, loan payments other than the mortgage, annual renewals (`cadence: annual` with `month`). `amount` is positive cents. Put each on the account it is really paid from (many subscriptions on a card, utilities by ACH from checking).

**Planned transfers** (`transfers`): only between tracked accounts: savings sweeps, allowances to kid accounts, brokerage or HSA contributions, a one-time move (`cadence: once`, `start` = the date). Card payments are not listed here; they come from each card's `autopay`.

**Storyline** (`storyline`): one entry per month from {{start_month}} for {{months}} months, each with 3-6 concrete life events that will drive that month's spending: a trip (one abroad if it fits the household), a returned purchase, a cancelled or new subscription, a medical or dental bill, a birthday or holiday, a car repair, a big purchase, back-to-school, guests visiting, a side-gig payment. Name merchants and rough amounts where it helps.

Make the household specific and a little messy, the way real people are: a forgotten subscription, splitting dinner bills on Venmo, a Costco habit, a favorite coffee shop.