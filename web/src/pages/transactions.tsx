import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatCategoryName, formatMoney } from "../format"
import { follow, hrefFor } from "../route"
import type { Account, Transaction } from "../types"
import { TransactionDrawer } from "../ui/transaction-drawer"

type Props = {
  workspace: BootWorkspace
  accountId?: string
}

const addDecimalStrings = (a: string, b: string): string => {
  const parse = (raw: string) => {
    const neg = raw.startsWith("-")
    const body = neg || raw.startsWith("+") ? raw.slice(1) : raw
    const [intPart = "0", fracPart = ""] = body.split(".")
    const digits = BigInt((intPart || "0") + fracPart)
    return { digits: neg ? -digits : digits, scale: fracPart.length }
  }
  const pa = parse(a.trim())
  const pb = parse(b.trim())
  const scale = Math.max(pa.scale, pb.scale)
  const sum = pa.digits * 10n ** BigInt(scale - pa.scale) + pb.digits * 10n ** BigInt(scale - pb.scale)
  if (scale === 0) return sum.toString()
  const neg = sum < 0n
  const abs = (neg ? -sum : sum).toString().padStart(scale + 1, "0")
  const frac = abs.slice(-scale).replace(/0+$/, "")
  const out = frac ? `${abs.slice(0, -scale)}.${frac}` : abs.slice(0, -scale)
  return neg && out !== "0" ? `-${out}` : out
}

export function Transactions(props: Props) {
  const ws = () => props.workspace.id
  const accountId = () => props.accountId

  const [accounts] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true&include_system=true"),
  )
  const [categories] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/categories?include_closed=true&include_system=true&include_balances=false"),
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
    const cats = categories.latest ?? []
    const catById = new Map(cats.map((c) => [c.id, c]))
    for (const c of cats) map.set(c.id, formatCategoryName(c, catById))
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

  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  createEffect(() => {
    ws()
    accountId()
    setSelectedId(null)
  })

  const loading = () => transactions.loading && !transactions.latest
  const rows = () => transactions.latest ?? []
  const selectedPreview = createMemo(() => {
    const id = selectedId()
    if (!id) return null
    return rows().find((r) => r.id === id) ?? null
  })
  const stepSelection = (delta: -1 | 1) => {
    const list = rows()
    const id = selectedId()
    if (!id || list.length === 0) return
    const idx = list.findIndex((r) => r.id === id)
    if (idx === -1) return
    const next = list[idx + delta]
    if (next) setSelectedId(next.id)
  }
  const accountCommodity = () => selectedAccount()?.commodity ?? props.workspace.currency
  const settledSum = createMemo(() => {
    const accId = accountId()
    const comm = accountCommodity()
    let sum = "0"
    for (const t of rows()) {
      if (t.pending || Boolean(t.deleted_at)) continue
      if (!accId || t.account_id === accId) {
        if (t.commodity === comm) sum = addDecimalStrings(sum, t.amount)
      } else if (t.splits) {
        for (const s of t.splits) {
          if (s.account_id === accId && s.commodity === comm) {
            sum = addDecimalStrings(sum, s.amount)
          }
        }
      }
    }
    return sum
  })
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
                  {formatMoney(selectedAccount()?.bank_balance, selectedAccount()?.bank_currency ?? accountCommodity())}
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
                    <tr
                      data-clickable=""
                      data-selected={selectedId() === tx.id ? "" : undefined}
                      data-dim={tx.pending || Boolean(tx.deleted_at) ? "" : undefined}
                      onClick={() => setSelectedId((cur) => (cur === tx.id ? null : tx.id))}
                    >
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
                              <a
                                class="row-link"
                                href={hrefFor(target())}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  follow(target())(e)
                                }}
                              >
                                {nameById().get(tx.account_id!) ?? tx.account_id}
                              </a>
                            )}
                          </Show>
                        </td>
                      </Show>
                      <td class="muted">{categoryLabel(tx)}</td>
                      <td class="hide-narrow muted">{tx.pending ? "pending" : "—"}</td>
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

      <TransactionDrawer
        workspaceId={props.workspace.id}
        workspaceSlug={props.workspace.slug}
        workspaceCurrency={props.workspace.currency}
        transactionId={selectedId()}
        preview={selectedPreview()}
        nameById={nameById()}
        onClose={() => setSelectedId(null)}
        onSelectTransaction={(id) => setSelectedId(id)}
        onStep={stepSelection}
      />
    </main>
  )
}