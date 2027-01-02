import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatCategoryName, formatMoney } from "../format"
import type { Account, InboxItem, InboxResult, InboxTxSummary, LoanChangeReason, Proposal } from "../types"
import { attempt } from "../ui/feedback"
import { TransactionDrawer } from "../ui/transaction-drawer"

type Props = { workspace: BootWorkspace }

type CategoryOption = { id: string; label: string }

const INTERACTIVE_SELECTOR = "button, select, input, textarea, a, label"

const REASON_LABELS: Record<string, string> = {
  uncategorized: "uncategorized",
  ambiguous_history: "mixed history",
  transfer: "transfer",
  cross_currency_transfer: "cross-currency transfer",
  loan_payment: "loan payment",
  loan_payment_changed: "payment changed",
  wait_for_link_expired: "wait expired",
  in_transit_expired: "transfer expired",
  ask_rule: "ask rule",
  split: "split",
  proposal: "proposal",
}

const LOAN_CHANGE_REASONS: ReadonlyArray<{ value: LoanChangeReason; label: string }> = [
  { value: "escrow_changed", label: "Escrow changed" },
  { value: "rate_changed", label: "Rate changed" },
  { value: "recast", label: "Recast" },
  { value: "one_time", label: "One-time" },
  { value: "other", label: "Other" },
]

const NEGATIVE_NONZERO = /^-(?!0+(?:\.0+)?$)/

const isOutflow = (amount: string): boolean => NEGATIVE_NONZERO.test(amount.trim())

const reasonLabel = (reason: string): string => REASON_LABELS[reason] ?? reason.replace(/_/g, " ")

const loanReasonLabel = (reason: string): string =>
  LOAN_CHANGE_REASONS.find((r) => r.value === reason)?.label ?? reason.replace(/_/g, " ")

const isInteractiveClick = (event: MouseEvent): boolean =>
  Boolean((event.target as HTMLElement | null)?.closest(INTERACTIVE_SELECTOR))

const isGroupedCategory = (item: InboxItem): boolean =>
  item.proposal.kind === "category" && item.count > 1

const primaryTxId = (item: InboxItem): string | null =>
  item.transactions[0]?.id ?? item.proposal.tx_ids[0] ?? null

const formatDateRange = (item: InboxItem): string =>
  item.date_min === item.date_max ? item.date_max : `${item.date_min} – ${item.date_max}`

function CategorySelect(props: {
  options: ReadonlyArray<CategoryOption>
  placeholder: string
  ariaLabel: string
  disabled: boolean
  onPick: (categoryId: string) => void
}) {
  return (
    <select
      class="field-select inbox-select"
      value=""
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      onChange={(event) => {
        const value = event.currentTarget.value
        event.currentTarget.value = ""
        if (value) props.onPick(value)
      }}
    >
      <option value="">{props.placeholder}</option>
      <For each={props.options}>{(opt) => <option value={opt.id}>{opt.label}</option>}</For>
    </select>
  )
}

function InboxChildRow(props: {
  tx: InboxTxSummary
  viewer: boolean
  busy: boolean
  selected: boolean
  accountName: string
  options: ReadonlyArray<CategoryOption>
  onSelect: (txId: string) => void
  onCategorize: (txId: string, categoryId: string) => void
}) {
  const title = () => props.tx.payee || props.tx.bank_text || "—"
  const subtitle = () =>
    props.tx.payee && props.tx.bank_text && props.tx.bank_text !== props.tx.payee ? props.tx.bank_text : null

  return (
    <tr
      class="inbox-child-row"
      data-clickable=""
      data-selected={props.selected ? "" : undefined}
      onClick={(event) => {
        if (isInteractiveClick(event)) return
        props.onSelect(props.tx.id)
      }}
    >
      <td class="nowrap muted">{props.tx.date}</td>
      <td>
        <div class="cell-title-row">
          <span>{title()}</span>
          <Show when={props.tx.pending}>
            <span class="faint">pending</span>
          </Show>
        </div>
        <Show when={subtitle()}>
          {(text) => (
            <div class="faint" style={{ "font-size": "12px" }}>
              {text()}
            </div>
          )}
        </Show>
      </td>
      <td class="hide-narrow muted nowrap">{props.accountName}</td>
      <td class="num nowrap">{formatMoney(props.tx.amount, props.tx.commodity)}</td>
      <td class="end">
        <Show when={!props.viewer}>
          <CategorySelect
            options={props.options}
            placeholder="Categorize…"
            ariaLabel={`Categorize ${title()} on ${props.tx.date}`}
            disabled={props.busy}
            onPick={(categoryId) => props.onCategorize(props.tx.id, categoryId)}
          />
        </Show>
      </td>
    </tr>
  )
}

type RowProps = {
  item: InboxItem
  viewer: boolean
  busy: string | null
  expanded: boolean
  selectedId: string | null
  pickedReason: string
  accountName: (id: string) => string
  categoryLabel: (id: string) => string
  optionsFor: (amount: string) => ReadonlyArray<CategoryOption>
  onToggleExpand: (proposalId: string) => void
  onToggleSelect: (txId: string) => void
  onPickReason: (proposalId: string, reason: string) => void
  onAccept: (proposal: Proposal, body: Record<string, unknown>, message?: string) => void
  onReject: (proposal: Proposal) => void
  onCategorizeTx: (txId: string, categoryId: string) => void
}

function InboxProposalRow(props: RowProps) {
  const item = () => props.item
  const proposal = () => props.item.proposal
  const grouped = () => isGroupedCategory(item())
  const isCategory = () => proposal().kind === "category" && "SetCategory" in proposal().payload
  const suggestedCategoryId = () => {
    const payload = proposal().payload
    return "SetCategory" in payload ? payload.SetCategory.category_id : null
  }
  const transferPayload = () => {
    const payload = proposal().payload
    return "LinkTransfer" in payload ? payload.LinkTransfer : null
  }
  const fromTx = () => item().transactions[0]
  const toTx = () => item().transactions[1]
  const crossCurrency = () => Boolean(transferPayload()?.cross_currency)
  const isSplit = () => "SplitNeeded" in proposal().payload
  const needsLoanReason = () => {
    const payload = proposal().payload
    return "ExplainLoanChange" in payload && !payload.ExplainLoanChange.suggested_reason
  }

  const title = () => {
    if (transferPayload()) {
      const from = fromTx()
      const to = toTx()
      if (crossCurrency() && from && to) return `${from.commodity} ↔ ${to.commodity} transfer`
      return from?.payee || from?.bank_text || item().payee || item().bank_text || "—"
    }
    return item().payee || item().bank_text || "—"
  }

  const subtitle = () => {
    if (transferPayload()) {
      const from = fromTx()
      const to = toTx()
      if (from && to) return `${props.accountName(from.account_id)} → ${props.accountName(to.account_id)}`
      if (from) return props.accountName(from.account_id)
      return null
    }
    const cur = item()
    return cur.payee && cur.bank_text && cur.bank_text !== cur.payee ? cur.bank_text : null
  }

  const summary = () => {
    const payload = proposal().payload
    if ("SetCategory" in payload) {
      const cid = payload.SetCategory.category_id
      return cid ? `Category: ${props.categoryLabel(cid)}` : null
    }
    if ("SplitNeeded" in payload) return "Needs split"
    if ("LinkLoanPayment" in payload) {
      const loanName = props.accountName(payload.LinkLoanPayment.loan_account_id)
      return payload.LinkLoanPayment.extra_principal
        ? `Link extra principal to ${loanName}`
        : `Link loan payment to ${loanName}`
    }
    if ("ExplainLoanChange" in payload) {
      const change = payload.ExplainLoanChange
      const from = formatMoney(change.from_total, item().commodity)
      const to = formatMoney(change.to_total, item().commodity)
      const suffix = change.suggested_reason ? ` (${loanReasonLabel(change.suggested_reason)})` : ""
      return `Payment changed: ${from} → ${to}${suffix}`
    }
    return null
  }

  const categoryToast = () => (grouped() ? `Categorized ${item().count} transactions` : "Categorized")

  const acceptCategory = (categoryId: string) => {
    props.onAccept(proposal(), { category_id: categoryId }, categoryToast())
  }

  const onRowClick = (event: MouseEvent) => {
    if (isInteractiveClick(event)) return
    if (grouped()) {
      props.onToggleExpand(proposal().id)
      return
    }
    const txId = primaryTxId(item())
    if (txId) props.onToggleSelect(txId)
  }

  const rowSelected = () => !grouped() && props.selectedId !== null && props.selectedId === primaryTxId(item())
  const reason = () => item().reason || proposal().reason
  const anyBusy = () => props.busy !== null

  return (
    <>
      <tr
        data-clickable=""
        data-selected={rowSelected() ? "" : undefined}
        aria-expanded={grouped() ? props.expanded : undefined}
        onClick={onRowClick}
      >
        <td class="nowrap muted">{grouped() ? formatDateRange(item()) : item().date_max}</td>
        <td>
          <div class="cell-title-row">
            <Show when={grouped()}>
              <span class="inbox-caret" aria-hidden="true">
                {props.expanded ? "▾" : "▸"}
              </span>
            </Show>
            <strong>{title()}</strong>
            <Show when={grouped()}>
              <span class="tag">{item().count} transactions</span>
            </Show>
            <Show when={item().pending}>
              <span class="faint">pending</span>
            </Show>
          </div>
          <Show when={subtitle()}>
            {(text) => (
              <div class="faint" style={{ "font-size": "12px" }}>
                {text()}
              </div>
            )}
          </Show>
          <Show when={item().latest_log}>
            {(log) => (
              <div class="muted" style={{ "font-size": "12px" }}>
                {log()}
              </div>
            )}
          </Show>
          <Show when={reason()}>
            <div class="tags" style={{ "margin-top": "4px" }}>
              <span class="tag">{reasonLabel(reason())}</span>
            </div>
          </Show>
          <Show when={summary() || proposal().evidence.length > 0}>
            <div class="inbox-proposals">
              <div class="inbox-proposal">
                <div class="inbox-proposal-body">
                  <Show when={summary()}>{(text) => <span>{text()}</span>}</Show>
                  <Show when={proposal().evidence.length > 0}>
                    <span class="muted">{proposal().evidence.join(" · ")}</span>
                  </Show>
                </div>
              </div>
            </div>
          </Show>
        </td>
        <td class="hide-narrow muted nowrap">{props.accountName(item().account_id)}</td>
        <td class="num nowrap">
          <Show
            when={transferPayload() && crossCurrency() && fromTx() && toTx()}
            fallback={
              <div class="inbox-amount-stack">
                <span>
                  {formatMoney(
                    transferPayload() ? (fromTx()?.amount ?? item().amount) : item().amount,
                    transferPayload() ? (fromTx()?.commodity ?? item().commodity) : item().commodity,
                  )}
                </span>
                <Show when={grouped()}>
                  <span class="inbox-amount-sub">each</span>
                </Show>
              </div>
            }
          >
            <div class="inbox-amount-stack">
              <span>{formatMoney(fromTx()!.amount, fromTx()!.commodity)}</span>
              <span class="inbox-amount-sub">{formatMoney(toTx()!.amount, toTx()!.commodity)}</span>
            </div>
          </Show>
        </td>
        <td class="end">
          <Show when={!props.viewer}>
            <div class="inbox-actions">
              <Show when={isCategory()}>
                <Show
                  when={suggestedCategoryId()}
                  fallback={
                    <>
                      <CategorySelect
                        options={props.optionsFor(item().amount)}
                        placeholder={grouped() ? `Categorize all ${item().count}…` : "Categorize…"}
                        ariaLabel={grouped() ? `Categorize all ${item().count} ${title()}` : `Categorize ${title()}`}
                        disabled={anyBusy()}
                        onPick={acceptCategory}
                      />
                      <Show when={reason() === "ask_rule"}>
                        <Button
                          variant={props.busy === `reject:${proposal().id}` ? "loading" : "ghost-muted"}
                          size="small"
                          disabled={anyBusy()}
                          onClick={() => props.onReject(proposal())}
                        >
                          Dismiss
                        </Button>
                      </Show>
                    </>
                  }
                >
                  {(cid) => (
                    <>
                      <CategorySelect
                        options={props.optionsFor(item().amount)}
                        placeholder="Other category…"
                        ariaLabel={`Choose a different category for ${title()}`}
                        disabled={anyBusy()}
                        onPick={acceptCategory}
                      />
                      <Button
                        variant={props.busy === `accept:${proposal().id}` ? "loading" : "contrast"}
                        size="small"
                        disabled={anyBusy()}
                        onClick={() => acceptCategory(cid())}
                      >
                        Accept
                      </Button>
                      <Button
                        variant={props.busy === `reject:${proposal().id}` ? "loading" : "ghost-muted"}
                        size="small"
                        disabled={anyBusy()}
                        onClick={() => props.onReject(proposal())}
                      >
                        Reject
                      </Button>
                    </>
                  )}
                </Show>
              </Show>

              <Show when={transferPayload()}>
                <Button
                  variant={props.busy === `accept:${proposal().id}` ? "loading" : "contrast"}
                  size="small"
                  disabled={anyBusy()}
                  onClick={() => props.onAccept(proposal(), {}, "Transfer linked")}
                >
                  Link
                </Button>
                <Button
                  variant={props.busy === `reject:${proposal().id}` ? "loading" : "ghost-muted"}
                  size="small"
                  disabled={anyBusy()}
                  onClick={() => props.onReject(proposal())}
                >
                  Reject
                </Button>
              </Show>

              <Show when={!isCategory() && !transferPayload()}>
                <Show when={needsLoanReason()}>
                  <select
                    class="field-select inbox-select"
                    value={props.pickedReason}
                    disabled={anyBusy()}
                    aria-label="Choose reason"
                    onChange={(event) => props.onPickReason(proposal().id, event.currentTarget.value)}
                  >
                    <option value="">Select reason…</option>
                    <For each={LOAN_CHANGE_REASONS}>
                      {(opt) => <option value={opt.value}>{opt.label}</option>}
                    </For>
                  </select>
                </Show>
                <Show when={!isSplit()} fallback={<span class="muted">Split via API or MCP</span>}>
                  <Button
                    variant={props.busy === `accept:${proposal().id}` ? "loading" : "contrast"}
                    size="small"
                    disabled={anyBusy() || (needsLoanReason() && !props.pickedReason)}
                    onClick={() =>
                      props.onAccept(
                        proposal(),
                        needsLoanReason() ? { reason: props.pickedReason } : {},
                      )
                    }
                  >
                    Accept
                  </Button>
                </Show>
                <Button
                  variant={props.busy === `reject:${proposal().id}` ? "loading" : "ghost-muted"}
                  size="small"
                  disabled={anyBusy()}
                  onClick={() => props.onReject(proposal())}
                >
                  Reject
                </Button>
              </Show>
            </div>
          </Show>
        </td>
      </tr>
      <Show when={grouped() && props.expanded}>
        <For each={item().transactions}>
          {(tx) => (
            <InboxChildRow
              tx={tx}
              viewer={props.viewer}
              busy={anyBusy()}
              selected={props.selectedId === tx.id}
              accountName={props.accountName(tx.account_id)}
              options={props.optionsFor(tx.amount)}
              onSelect={props.onToggleSelect}
              onCategorize={props.onCategorizeTx}
            />
          )}
        </For>
      </Show>
    </>
  )
}

export function Inbox(props: Props) {
  const ws = () => props.workspace.id
  const viewer = () => props.workspace.role === "viewer"

  const [inbox, { refetch }] = createResource(ws, (id) => wsRead<InboxResult>(id, "/inbox"))
  const [categories] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/categories?include_balances=false"),
  )
  const [accounts] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true&include_system=true"),
  )

  const [busy, setBusy] = createSignal<string | null>(null)
  const [pickedReason, setPickedReason] = createSignal<Record<string, string>>({})
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({})
  const [selectedId, setSelectedId] = createSignal<string | null>(null)

  createEffect(() => {
    ws()
    setSelectedId(null)
    setExpanded({})
    setPickedReason({})
  })

  const accountNameById = createMemo(() => {
    const map = new Map<string, string>()
    for (const acc of accounts.latest ?? []) map.set(acc.id, acc.name)
    return map
  })

  const categoryData = createMemo(() => {
    const all = categories.latest ?? []
    const byId = new Map(all.map((cat) => [cat.id, cat]))
    const labelById = new Map<string, string>()
    const expense: Array<CategoryOption> = []
    const income: Array<CategoryOption> = []
    for (const cat of all) {
      const label = formatCategoryName(cat, byId)
      labelById.set(cat.id, label)
      if (cat.closed || cat.deleted_at) continue
      if (cat.kind === "expense") expense.push({ id: cat.id, label })
      else if (cat.kind === "income") income.push({ id: cat.id, label })
    }
    expense.sort((a, b) => a.label.localeCompare(b.label))
    income.sort((a, b) => a.label.localeCompare(b.label))
    return { labelById, expense, income }
  })

  const paymentAccount = () => (accounts.latest ?? []).find((a) => a.system_kind === "payment")

  const optionsFor = (amount: string): ReadonlyArray<CategoryOption> => {
    const base = isOutflow(amount) ? categoryData().expense : categoryData().income
    const pay = paymentAccount()
    return pay ? [...base, { id: pay.id, label: "Payment" }] : base
  }

  const accountName = (id: string): string => accountNameById().get(id) ?? id

  const categoryLabel = (id: string): string => {
    const pay = paymentAccount()
    if (pay && pay.id === id) return "Payment"
    return categoryData().labelById.get(id) ?? id
  }

  const acceptProposal = async (
    proposal: Proposal,
    body: Record<string, unknown> = {},
    message = "Proposal accepted",
  ) => {
    setBusy(`accept:${proposal.id}`)
    const ok = await attempt(
      () => wsApi(ws(), `/proposals/${encodeURIComponent(proposal.id)}/accept`, { method: "POST", body }),
      message,
    )
    setBusy(null)
    if (ok) void refetch()
  }

  const rejectProposal = async (proposal: Proposal) => {
    setBusy(`reject:${proposal.id}`)
    const ok = await attempt(
      () => wsApi(ws(), `/proposals/${encodeURIComponent(proposal.id)}/reject`, { method: "POST", body: {} }),
      "Proposal rejected",
    )
    setBusy(null)
    if (ok) void refetch()
  }

  const categorizeTx = async (txId: string, categoryId: string) => {
    if (!categoryId) return
    setBusy(`cat:${txId}`)
    const ok = await attempt(
      () =>
        wsApi(ws(), `/transactions/${encodeURIComponent(txId)}`, {
          method: "PATCH",
          body: { category_id: categoryId },
        }),
      "Categorized",
    )
    setBusy(null)
    if (ok) void refetch()
  }

  const items = () => inbox.latest?.items ?? []
  const total = () => inbox.latest?.total ?? items().length
  const transactionCount = () => inbox.latest?.transaction_count ?? total()
  const loading = () => inbox.loading && !inbox.latest

  const nameById = createMemo(() => {
    const map = new Map<string, string>(accountNameById())
    for (const [id, label] of categoryData().labelById) map.set(id, label)
    return map
  })

  const stepSelection = (delta: -1 | 1) => {
    const id = selectedId()
    if (!id) return
    const open = expanded()
    const ids: Array<string> = []
    for (const item of items()) {
      if (isGroupedCategory(item) && open[item.proposal.id]) {
        for (const tx of item.transactions) ids.push(tx.id)
      } else {
        const first = primaryTxId(item)
        if (first) ids.push(first)
      }
    }
    const idx = ids.indexOf(id)
    if (idx === -1) return
    const next = ids[idx + delta]
    if (next) setSelectedId(next)
  }

  return (
    <main class="shell fade-in">
      <div class="section-heading">
        <div class="heading-inline">
          <h1 class="page-title">Inbox</h1>
          <Show when={!loading()}>
            <span class="muted">
              {total()}
              <Show when={transactionCount() > total()}> · {transactionCount()} transactions</Show>
            </span>
          </Show>
          <Show when={loading()}>
            <span class="spinner spinner-lg" role="status" aria-label="Loading inbox" title="Loading inbox" />
          </Show>
        </div>
      </div>
      <p class="page-lede" style={{ "margin-bottom": "20px" }}>
        Open proposals that need review.
      </p>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Proposal</th>
              <th scope="col" class="hide-narrow">
                Account
              </th>
              <th scope="col" class="num">
                Amount
              </th>
              <th scope="col" class="end">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={items()}>
              {(item) => (
                <InboxProposalRow
                  item={item}
                  viewer={viewer()}
                  busy={busy()}
                  expanded={Boolean(expanded()[item.proposal.id])}
                  selectedId={selectedId()}
                  pickedReason={pickedReason()[item.proposal.id] ?? ""}
                  accountName={accountName}
                  categoryLabel={categoryLabel}
                  optionsFor={optionsFor}
                  onToggleExpand={(id) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))}
                  onToggleSelect={(txId) => setSelectedId((cur) => (cur === txId ? null : txId))}
                  onPickReason={(id, reason) => setPickedReason((prev) => ({ ...prev, [id]: reason }))}
                  onAccept={(proposal, body, message) => void acceptProposal(proposal, body, message)}
                  onReject={(proposal) => void rejectProposal(proposal)}
                  onCategorizeTx={(txId, categoryId) => void categorizeTx(txId, categoryId)}
                />
              )}
            </For>
          </tbody>
        </table>
        <Show when={!inbox.loading && items().length === 0}>
          <p class="table-empty">Inbox is clear — nothing needs review.</p>
        </Show>
      </div>

      <TransactionDrawer
        workspaceId={props.workspace.id}
        workspaceSlug={props.workspace.slug}
        workspaceCurrency={props.workspace.currency}
        transactionId={selectedId()}
        nameById={nameById()}
        onClose={() => setSelectedId(null)}
        onSelectTransaction={(id) => setSelectedId(id)}
        onStep={stepSelection}
      />
    </main>
  )
}
