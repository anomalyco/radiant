import { createMemo, createResource, For, Show } from "solid-js"
import { wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatMoney } from "../format"
import { follow, hrefFor } from "../route"
import type { Account, Transaction } from "../types"

type Props = {
  workspace: BootWorkspace
  accountId?: string
}

export function Transactions(props: Props) {
  const ws = () => props.workspace.id
  const accountId = () => props.accountId

  const [accounts] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true&include_system=true"),
  )
  const [categories] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/categories?include_closed=true&include_system=true"),
  )
  const [transactions] = createResource(
    () => ({ ws: ws(), accountId: accountId() }),
    ({ ws: id, accountId: acc }) =>
      wsRead<ReadonlyArray<Transaction>>(
        id,
        acc ? `/transactions?account_id=${encodeURIComponent(acc)}&limit=500` : "/transactions?limit=500",
      ),
  )

  const nameById = createMemo(() => {
    const map = new Map<string, string>()
    for (const a of accounts.latest ?? []) map.set(a.id, a.name)
    for (const c of categories.latest ?? []) map.set(c.id, c.name)
    return map
  })

  const selectedAccount = createMemo(() => {
    const id = accountId()
    if (!id) return undefined
    return (accounts.latest ?? []).find((a) => a.id === id)
  })

  const categoryLabel = (tx: Transaction) => {
    if (tx.splits && tx.splits.length > 0) return `Split (${tx.splits.length})`
    if (tx.transfer) return "Transfer"
    if (tx.category_id) return nameById().get(tx.category_id) ?? tx.category_id
    return "—"
  }

  const loading = () => transactions.loading && !transactions.latest
  const rows = () => transactions.latest ?? []
  const accountCommodity = () => selectedAccount()?.commodity ?? props.workspace.currency
  const settledSum = createMemo(() =>
    String(
      rows()
        .filter((t) => !t.pending && !t.voided && t.commodity === accountCommodity())
        .reduce((sum, t) => sum + Number(t.amount), 0),
    ),
  )
  const backTarget = () => ({ kind: "workspace" as const, slug: props.workspace.slug, tab: "accounts" as const })

  return (
    <main class="shell fade-in">
      <Show
        when={accountId()}
        fallback={
          <section class="section">
            <p class="eyebrow">Debug</p>
            <div class="section-heading">
              <div class="heading-inline">
                <h1 class="page-title">Transactions</h1>
                <Show when={loading()}>
                  <span class="spinner spinner-lg" role="status" aria-label="Loading transactions" title="Loading transactions" />
                </Show>
                <Show when={!loading()}>
                  <span class="section-hint">{rows().length} shown</span>
                </Show>
              </div>
            </div>
            <p class="page-lede">Dev-only view of ledger transactions (up to 500 most recent).</p>
          </section>
        }
      >
        <section class="section">
          <p class="eyebrow">
            <a class="back-link" href={hrefFor(backTarget())} onClick={follow(backTarget())}>
              ← Accounts
            </a>
            <Show when={selectedAccount()}>
              {(acc) => <> · {acc().kind}{acc().closed ? " · closed" : ""}</>}
            </Show>
          </p>
          <div class="section-heading">
            <div class="heading-inline">
              <h1 class="page-title">{selectedAccount()?.name ?? "Account"}</h1>
              <Show when={loading()}>
                <span class="spinner spinner-lg" role="status" aria-label="Loading transactions" title="Loading transactions" />
              </Show>
            </div>
          </div>
          <Show when={selectedAccount()?.description}>
            <p class="page-lede">{selectedAccount()?.description}</p>
          </Show>
          <div class="card stat-grid">
            <div class="stat">
              <span class="stat-label">Balance</span>
              <strong class="stat-value">
                {formatMoney(selectedAccount()?.book_balance ?? settledSum(), accountCommodity())}
              </strong>
              <Show
                when={
                  selectedAccount()?.commodity &&
                  selectedAccount()?.commodity !== props.workspace.currency &&
                  selectedAccount()?.base_balance
                }
              >
                <span class="stat-label">{formatMoney(selectedAccount()?.base_balance, props.workspace.currency)}</span>
              </Show>
            </div>
            <Show when={selectedAccount()?.bank_balance !== null && selectedAccount()?.bank_balance !== undefined}>
              <div class="stat">
                <span class="stat-label">Bank balance</span>
                <strong class="stat-value">
                  {formatMoney(selectedAccount()?.bank_balance, accountCommodity())}
                </strong>
              </div>
            </Show>
            <Show
              when={
                selectedAccount()?.drift !== null &&
                selectedAccount()?.drift !== undefined &&
                Number(selectedAccount()?.drift) !== 0
              }
            >
              <div class="stat">
                <span class="stat-label">Drift</span>
                <strong class="stat-value">{formatMoney(selectedAccount()?.drift, accountCommodity())}</strong>
              </div>
            </Show>
            <div class="stat">
              <span class="stat-label">Transactions</span>
              <strong class="stat-value">{rows().length}</strong>
            </div>
          </div>
        </section>
      </Show>

      <section class="section">
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Payee</th>
                <Show when={!accountId()}>
                  <th scope="col" class="hide-narrow">Account</th>
                </Show>
                <th scope="col">Category</th>
                <th scope="col" class="hide-narrow">Status</th>
                <th scope="col" class="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(tx) => {
                  const accTarget = () =>
                    tx.account_id
                      ? { kind: "workspace" as const, slug: props.workspace.slug, tab: "accounts" as const, accountId: tx.account_id }
                      : null
                  return (
                    <tr data-dim={tx.pending || tx.voided ? "" : undefined}>
                      <td class="mono muted" style={{ "white-space": "nowrap" }}>{tx.date}</td>
                      <td>
                        <span class="cell-title">
                          <strong>{tx.payee ?? "—"}</strong>
                          <Show when={tx.pending}>
                            <span>pending</span>
                          </Show>
                        </span>
                      </td>
                      <Show when={!accountId()}>
                        <td class="hide-narrow muted">
                          <Show when={accTarget()} fallback="—">
                            {(target) => (
                              <a class="row-link" href={hrefFor(target())} onClick={follow(target())}>
                                {nameById().get(tx.account_id!) ?? tx.account_id}
                              </a>
                            )}
                          </Show>
                        </td>
                      </Show>
                      <td class="muted">{categoryLabel(tx)}</td>
                      <td class="hide-narrow muted">{tx.reconciled ? "reconciled" : tx.pending ? "pending" : "—"}</td>
                      <td class="num" style={{ color: Number(tx.amount) > 0 ? "var(--positive)" : undefined }}>
                        <strong>{formatMoney(tx.amount, tx.commodity)}</strong>
                        <Show when={tx.commodity !== props.workspace.currency && tx.base_amount}>
                          <span class="muted"> · {formatMoney(tx.base_amount, props.workspace.currency)}</span>
                        </Show>
                      </td>
                    </tr>
                  )
                }}
              </For>
            </tbody>
          </table>
          <Show when={!loading() && rows().length === 0}>
            <p class="table-empty">No transactions yet</p>
          </Show>
        </div>
      </section>
    </main>
  )
}