# Default Categories

Seeded atomically into every new workspace (`v2_create_workspace`, and re-seeded on `POST /api/v1/workspaces/{ws}/dev/reset`) from `src/default_categories.blood` as normal, editable double-entry `account` rows (`commodity = NULL`, `system_kind = NULL`, 46 total: 4 flat `income` + 11 `expense` parent groups + 31 `expense` children). Stored as `AccountOp.Create` rows in `change` (`batch_id = bat_seed_<workspace_id>`, no `batch` row so Activity starts clean; preserved by `rebuild_workspace_ledger`).

## Income (`kind: income`, flat — no parent group)

- **Salary** — Paychecks, wages, and bonuses
- **Refunds** — Consulting, contract, and side income
- **Interest & Dividends** — Bank interest, dividends, and investment payouts
- **Other Income** — Gifts received, tax refunds, and miscellaneous inflows *(purchase refunds go back to the original expense category)*

---

## Expenses (`kind: expense`, 2 levels)

### Home
- **Rent & Mortgage** — Rent, or full mortgage payment when not splitting principal and interest
- **Home Maintenance** — Repairs, cleaning, lawn care, and home improvement
- **Home Insurance** - home insurane

### Bills & Utilities
- **Power** — Power and heating
- **Gas** - Gas
- **Water** — Water, sewer, and garbage
- **Trash** - Trash
- **Internet** — Home internet and mobile plans
- **Phone** - Phone
- **Subscriptions** — Streaming, software, cloud storage, news, and recurring memberships

### Food & Drink
- **Groceries** — Supermarkets, farmers markets, and food staples
- **Restaurants** — Dining out, takeout, and food delivery

### Transportation
- **Gas** — Fuel and electric vehicle charging
- **Auto Maintenance** — Repairs, oil changes, car wash, and registration
- **Auto Insurance** — Car insurance premiums

### Shopping
- **Clothing** — Apparel, shoes, and accessories
- **Electronics** — Computers, phones, gadgets, and gear

### Health
- **Medical** — Doctors, hospitals, urgent care, therapy, and lab work
- **Dental & Vision** — Dentists, optometrists, glasses, and contacts
- **Fitness** — Gyms, studios, sports, and wellness
- **Health Insurance** -- health insurnace premiums

### Entertainment
- **Events** — Concerts, movies, sports, and museums
- **Media** — Books, audiobooks, and one-off digital purchases

### Travel
- **Flights** — Airfare and airline fees
- **Lodging** — Hotels, Airbnbs, and vacation rentals

### Personal
- **Kids** — Daycare, babysitting, and kids' expenses
- **Pets** — Vet visits, pet food, and supplies

### Gifts & Giving
- **Gifts** — Birthdays, holidays, and presents
- **Donations** — Charity and nonprofit contributions

### Financial & Taxes
- **Taxes** — Federal, state, local, and property taxes
- **Fees** — Bank fees, ATM fees, and credit card or loan interest
