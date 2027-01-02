# Default Categories

Seeded atomically into every new workspace (`v2_create_workspace`, and re-seeded on `POST /api/v1/workspaces/{ws}/dev/reset`) from `src/default_categories.blood` as normal, editable double-entry `account` rows (`commodity = NULL`, `system_kind = NULL`, 46 total: 4 flat `income` + 11 `expense` parent groups + 31 `expense` children). Stored as `AccountOp.Create` rows in `change` (`batch_id = bat_seed_<workspace_id>`, no `batch` row so Activity starts clean; preserved by `rebuild_workspace_ledger`). `Payment` is now a system `equity` account (`system_kind = 'payment'`), not an expense category.

## Income (`kind: income`, flat — no parent group)

- **Salary** — Paychecks, wages, and bonuses
- **Refunds** — Refunds, rebates, and reimbursements
- **Interest & Dividends** — Bank interest, dividends, and investment payouts
- **Other Income** — Gifts received, tax refunds, and miscellaneous income

---

## Expenses (`kind: expense`, 2 levels)

### Home
*Housing, rent, mortgage, and home upkeep*
- **Rent & Mortgage** — Rent and mortgage payments
- **Home Maintenance** — Repairs, cleaning, lawn care, and home improvement
- **Home Insurance** — Homeowners and renters insurance premiums

### Bills & Utilities
*Recurring household utilities and bills*
- **Power** — Electricity and electric utility bills
- **Gas** — Natural gas and home heating
- **Water** — Water and sewer service
- **Trash** — Garbage, recycling, and waste collection
- **Internet** — Home internet, broadband, and cable
- **Phone** — Mobile and landline phone plans
- **Subscriptions** — Streaming, software, cloud, and recurring memberships

### Food & Drink
*Groceries, dining, and drinks*
- **Groceries** — Supermarkets, farmers markets, and food staples
- **Restaurants** — Dining out, cafes, coffee, takeout, and delivery

### Transportation
*Driving, transit, rideshare, parking, and tolls*
- **Gas** — Fuel, gasoline, and EV charging
- **Auto Maintenance** — Car repairs, oil changes, car wash, and registration
- **Auto Insurance** — Car insurance premiums

### Shopping
*General retail, online orders, and everyday merchandise*
- **Clothing** — Apparel, shoes, and accessories
- **Electronics** — Computers, phones, gadgets, and gear

### Health
*Healthcare, medical, and wellness*
- **Medical** — Doctors, hospitals, pharmacy, therapy, and lab work
- **Dental & Vision** — Dentists, optometrists, glasses, and contacts
- **Fitness** — Gyms, studios, sports, and wellness
- **Health Insurance** — Health, dental, and vision insurance premiums

### Entertainment
*Fun, leisure, and recreation*
- **Events** — Concerts, movies, sports, and museums
- **Media** — Books, music, games, and digital purchases

### Travel
*Trips, vacations, and travel transit*
- **Flights** — Airfare and airline tickets
- **Lodging** — Hotels, motels, and vacation rentals

### Personal
*Personal care, education, and household life*
- **Kids** — Childcare, daycare, babysitting, and kids' expenses
- **Pets** — Vet visits, pet food, and pet supplies

### Gifts & Giving
*Gifts and charitable giving*
- **Gifts** — Birthdays, holidays, and presents
- **Donations** — Charity and nonprofit contributions

### Financial & Taxes
*Taxes, fees, and financial services*
- **Taxes** — Federal, state, local, and property taxes
- **Fees** — Bank fees, ATM fees, overdrafts, and interest charges
