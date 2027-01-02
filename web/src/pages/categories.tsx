import { createMemo, createResource, For, Show } from "solid-js"
import { wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatMoney } from "../format"
import type { Account } from "../types"

type Props = { workspace: BootWorkspace }

type CategoryRow = {
  readonly account: Account
  readonly depth: number
  readonly hasChildren: boolean
  readonly rollup: string | null
}

const addDecimals = (amounts: ReadonlyArray<string>): string => {
  let maxScale = 0
  const parsed = amounts.map((raw) => {
    const t = raw.trim()
    const neg = t.startsWith("-")
    const body = neg || t.startsWith("+") ? t.slice(1) : t
    const [i = "0", f = ""] = body.split(".")
    if (f.length > maxScale) maxScale = f.length
    return { neg, i: i || "0", f }
  })
  let total = 0n
  for (const p of parsed) {
    const digits = BigInt(p.i + p.f.padEnd(maxScale, "0"))
    total += p.neg ? -digits : digits
  }
  if (total === 0n) return "0"
  const neg = total < 0n
  const abs = (neg ? -total : total).toString().padStart(maxScale + 1, "0")
  if (maxScale === 0) return `${neg ? "-" : ""}${abs}`
  const frac = abs.slice(-maxScale).replace(/0+$/, "")
  const out = frac ? `${abs.slice(0, -maxScale)}.${frac}` : abs.slice(0, -maxScale)
  return neg ? `-${out}` : out
}

const buildTree = (items: ReadonlyArray<Account>): ReadonlyArray<CategoryRow> => {
  const byId = new Map(items.map((c) => [c.id, c]))
  const childrenByParent = new Map<string, Array<Account>>()
  const roots: Array<Account> = []
  for (const c of items) {
    if (c.parent_id && byId.has(c.parent_id)) {
      const list = childrenByParent.get(c.parent_id) ?? []
      list.push(c)
      childrenByParent.set(c.parent_id, list)
    } else {
      roots.push(c)
    }
  }
  const byName = (a: Account, b: Account) => a.name.localeCompare(b.name)
  roots.sort(byName)
  for (const list of childrenByParent.values()) list.sort(byName)

  const out: Array<CategoryRow> = []
  const seen = new Set<string>()
  const collectSum = (node: Account, visited: Set<string>): string => {
    if (visited.has(node.id)) return "0"
    visited.add(node.id)
    const vals = [node.base_balance ?? node.book_balance ?? "0"]
    for (const child of childrenByParent.get(node.id) ?? []) {
      vals.push(collectSum(child, visited))
    }
    return addDecimals(vals)
  }
  const visit = (node: Account, depth: number) => {
    if (seen.has(node.id)) return
    seen.add(node.id)
    const kids = childrenByParent.get(node.id) ?? []
    const rollup = kids.length > 0 ? collectSum(node, new Set()) : null
    out.push({ account: node, depth, hasChildren: kids.length > 0, rollup })
    for (const child of kids) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  return out
}

export function Categories(props: Props) {
  const ws = () => props.workspace.id
  const [categories] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/categories?include_closed=true"),
  )

  const all = () => categories.latest ?? []
  const loading = () => categories.loading && !categories.latest
  const incomeRows = createMemo(() => buildTree(all().filter((c) => c.kind === "income")))
  const expenseRows = createMemo(() => buildTree(all().filter((c) => c.kind === "expense")))

  const renderTable = (rows: () => ReadonlyArray<CategoryRow>, emptyText: string) => (
    <div class="table-scroll">
      <table class="data-table">
        <thead>
          <tr>
            <th scope="col">Category</th>
            <th scope="col" class="hide-narrow">Description</th>
            <th scope="col" class="num hide-narrow">Direct</th>
            <th scope="col" class="num">Total</th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {(row) => {
              const direct = () => row.account.base_balance ?? row.account.book_balance
              const total = () => row.rollup ?? direct()
              return (
                <tr data-dim={row.account.closed ? "" : undefined}>
                  <td style={{ "padding-left": `${12 + row.depth * 20}px`, "white-space": "nowrap" }}>
                    <span class="cell-title-row">
                      <Show when={row.depth > 0}>
                        <span class="muted" aria-hidden="true">└</span>
                      </Show>
                      <Show when={row.depth === 0} fallback={<span>{row.account.name}</span>}>
                        <strong>{row.account.name}</strong>
                      </Show>
                      <Show when={row.account.closed}>
                        <span class="drawer-pill">closed</span>
                      </Show>
                    </span>
                  </td>
                  <td class="hide-narrow muted">{row.account.description ?? "—"}</td>
                  <td class="num hide-narrow muted">
                    {row.hasChildren ? formatMoney(direct(), props.workspace.currency) : "—"}
                  </td>
                  <td class="num">
                    <Show
                      when={row.depth === 0}
                      fallback={<span>{formatMoney(total(), props.workspace.currency)}</span>}
                    >
                      <strong>{formatMoney(total(), props.workspace.currency)}</strong>
                    </Show>
                  </td>
                </tr>
              )
            }}
          </For>
        </tbody>
      </table>
      <Show when={!loading() && rows().length === 0}>
        <p class="table-empty">{emptyText}</p>
      </Show>
    </div>
  )

  return (
    <main class="shell fade-in">
      <section class="section">
        <div class="section-heading">
          <div class="heading-inline">
            <h1 class="page-title">Categories</h1>
            <Show when={loading()}>
              <span class="spinner spinner-lg" role="status" aria-label="Loading categories" title="Loading categories" />
            </Show>
            <Show when={!loading()}>
              <span class="section-hint">{all().length} total</span>
            </Show>
          </div>
        </div>
        <p class="page-lede">Income and expense accounts in this workspace, with descriptions and rolled-up balances.</p>
      </section>

      <section class="section">
        <div class="section-heading">
          <div class="heading-inline">
            <h2>Income</h2>
            <span class="section-hint">{incomeRows().length}</span>
          </div>
        </div>
        {renderTable(incomeRows, "No income categories")}
      </section>

      <section class="section">
        <div class="section-heading">
          <div class="heading-inline">
            <h2>Expenses</h2>
            <span class="section-hint">{expenseRows().length}</span>
          </div>
        </div>
        {renderTable(expenseRows, "No expense categories")}
      </section>
    </main>
  )
}