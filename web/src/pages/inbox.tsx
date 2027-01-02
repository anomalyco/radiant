import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatCategoryName, formatMoney } from "../format"
import type { Account, InboxItem, InboxResult, LoanChangeReason, Proposal } from "../types"
import { attempt } from "../ui/feedback"
import { TransactionDrawer } from "../ui/transaction-drawer"

type Props = { workspace: BootWorkspace }

type CategoryOption = { id: string; label: string }

const REASON_LABELS: Record<string, string> = {
  uncategorized: "uncategorized",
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

export function Inbox(props: Props) {
  const ws = () => props.workspace.id
  const viewer = () => props.workspace.role === "viewer"

  const [inbox, { refetch }] = createResource(ws, (id) => wsRead<InboxResult>(id, "/inbox"))
  const [categories] = createResource(ws, (id) => wsRead<ReadonlyArray<Account>>(id, "/categories?include_balances=false"))
  const [accounts] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true&include_system=true"),
  )

  const [busy, setBusy] = createSignal<string | null>(null)
  const [pickedCategory, setPickedCategory] = createSignal<Record<string, string>>({})
  const [pickedReason, setPickedReason] = createSignal<Record<string, string>>({})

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

  const optionsFor = (item: InboxItem): ReadonlyArray<CategoryOption> => {
    const base = isOutflow(item.amount) ? categoryData().expense : categoryData().income
    const pay = paymentAccount()
    return pay ? [...base, { id: pay.id, label: "Payment" }] : base
  }

  const openProposals = (item: InboxItem): ReadonlyArray<Proposal> =>
    item.proposals.filter((p) => p.status === "open")

  const hasSetCategoryProposal = (item: InboxItem): boolean =>
    openProposals(item).some((p) => "SetCategory" in p.payload)

  const acceptProposal = async (proposal: Proposal, body: Record<string, unknown> = {}) => {
    setBusy(`accept:${proposal.id}`)
    const ok = await attempt(
      () => wsApi(ws(), `/proposals/${encodeURIComponent(proposal.id)}/accept`, { method: "POST", body }),
      "Proposal accepted",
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

  const categorizeItem = async (item: InboxItem, categoryId: string) => {
    if (!categoryId) return
    setBusy(`cat:${item.transaction_id}`)
    const ok = await attempt(
      () =>
        wsApi(ws(), `/transactions/${encodeURIComponent(item.transaction_id)}`, {
          method: "PATCH",
          body: { category_id: categoryId },
        }),
      "Categorized",
    )
    setBusy(null)
    if (ok) void refetch()
  }

  const proposalSummary = (proposal: Proposal, commodity: string): string => {
    const payload = proposal.payload
    if ("LinkTransfer" in payload) {
      return payload.LinkTransfer.cross_currency ? "Link cross-currency transfer" : "Link transfer"
    }
    if ("SetCategory" in payload) {
      const cid = payload.SetCategory.category_id
      if (!cid) return "Choose a category"
      return `Category: ${categoryData().labelById.get(cid) ?? cid}`
    }
    if ("SplitNeeded" in payload) {
      return "Needs split"
    }
    if ("LinkLoanPayment" in payload) {
      const loanName = accountNameById().get(payload.LinkLoanPayment.loan_account_id) ?? payload.LinkLoanPayment.loan_account_id
      return payload.LinkLoanPayment.extra_principal
        ? `Link extra principal to ${loanName}`
        : `Link loan payment to ${loanName}`
    }
    const change = payload.ExplainLoanChange
    const from = formatMoney(change.from_total, commodity)
    const to = formatMoney(change.to_total, commodity)
    const suffix = change.suggested_reason ? ` (${loanReasonLabel(change.suggested_reason)})` : ""
    return `Payment changed: ${from} → ${to}${suffix}`
  }

  const items = () => inbox.latest?.items ?? []
  const total = () => inbox.latest?.total ?? items().length
  const loading = () => inbox.loading && !inbox.latest

  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  createEffect(() => {
    ws()
    setSelectedId(null)
  })

  const nameById = createMemo(() => {
    const map = new Map<string, string>(accountNameById())
    for (const [id, label] of categoryData().labelById) map.set(id, label)
    return map
  })

  const stepSelection = (delta: -1 | 1) => {
    const list = items()
    const id = selectedId()
    if (!id || list.length === 0) return
    const idx = list.findIndex((r) => r.transaction_id === id)
    if (idx === -1) return
    const next = list[idx + delta]
    if (next) setSelectedId(next.transaction_id)
  }

  return (
    <main class="shell fade-in">
      <div class="section-heading">
        <div class="heading-inline">
          <h1 class="page-title">Inbox</h1>
          <Show when={!loading()}>
            <span class="muted">{total()}</span>
          </Show>
          <Show when={loading()}>
            <span class="spinner spinner-lg" role="status" aria-label="Loading inbox" title="Loading inbox" />
          </Show>
        </div>
      </div>
      <p class="page-lede" style={{ "margin-bottom": "20px" }}>
        Transactions and proposals that need review.
      </p>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Transaction</th>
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
              {(item) => {
                const proposals = () => openProposals(item)
                const showInlineCategory = () =>
                  !viewer() &&
                  (item.reasons.includes("uncategorized") || item.reasons.includes("in_transit_expired")) &&
                  !hasSetCategoryProposal(item)
                const title = () => item.payee || item.bank_text || "—"
                const subtitle = () =>
                  item.payee && item.bank_text && item.bank_text !== item.payee ? item.bank_text : null

                return (
                  <tr
                    data-clickable=""
                    data-selected={selectedId() === item.transaction_id ? "" : undefined}
                    onClick={(e) => {
                      if ((e.target as HTMLElement | null)?.closest("button, select, input, textarea, a, label")) return
                      setSelectedId((cur) => (cur === item.transaction_id ? null : item.transaction_id))
                    }}
                  >
                    <td class="nowrap muted">{item.date}</td>
                    <td>
                      <div class="cell-title-row">
                        <strong>{title()}</strong>
                        <Show when={item.pending}>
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
                      <Show when={item.latest_log}>
                        {(log) => (
                          <div class="muted" style={{ "font-size": "12px" }}>
                            {log()}
                          </div>
                        )}
                      </Show>
                      <Show when={item.reasons.length > 0}>
                        <div class="tags" style={{ "margin-top": "4px" }}>
                          <For each={item.reasons}>
                            {(reason) => <span class="tag">{reasonLabel(reason)}</span>}
                          </For>
                        </div>
                      </Show>
                      <Show when={!viewer() && proposals().length > 0}>
                        <div class="inbox-proposals">
                          <For each={proposals()}>
                            {(proposal) => {
                              const needsCategory = () =>
                                "SetCategory" in proposal.payload && proposal.payload.SetCategory.category_id === null
                              const isSplit = () => "SplitNeeded" in proposal.payload
                              const needsReason = () =>
                                "ExplainLoanChange" in proposal.payload &&
                                !proposal.payload.ExplainLoanChange.suggested_reason
                              const chosenCat = () => pickedCategory()[proposal.id] ?? ""
                              const chosenReason = () => pickedReason()[proposal.id] ?? ""
                              const acceptDisabled = () =>
                                busy() !== null ||
                                (needsCategory() && !chosenCat()) ||
                                (needsReason() && !chosenReason())

                              const onAccept = () => {
                                if (needsCategory()) {
                                  void acceptProposal(proposal, { category_id: chosenCat() })
                                } else if (needsReason()) {
                                  void acceptProposal(proposal, { reason: chosenReason() })
                                } else {
                                  void acceptProposal(proposal, {})
                                }
                              }

                              return (
                                <div class="inbox-proposal">
                                  <div class="inbox-proposal-body">
                                    <span>{proposalSummary(proposal, item.commodity)}</span>
                                    <Show when={proposal.evidence.length > 0}>
                                      <span class="muted">{proposal.evidence.join(" · ")}</span>
                                    </Show>
                                  </div>
                                  <div class="inbox-proposal-actions">
                                    <Show when={needsCategory()}>
                                      <select
                                        class="field-select inbox-select"
                                        value={chosenCat()}
                                        disabled={busy() !== null}
                                        aria-label="Choose category"
                                        onChange={(event) => {
                                          const value = event.currentTarget.value
                                          setPickedCategory((prev) => ({ ...prev, [proposal.id]: value }))
                                        }}
                                      >
                                        <option value="">Select category…</option>
                                        <For each={optionsFor(item)}>
                                          {(opt) => <option value={opt.id}>{opt.label}</option>}
                                        </For>
                                      </select>
                                    </Show>
                                    <Show when={needsReason()}>
                                      <select
                                        class="field-select inbox-select"
                                        value={chosenReason()}
                                        disabled={busy() !== null}
                                        aria-label="Choose reason"
                                        onChange={(event) => {
                                          const value = event.currentTarget.value
                                          setPickedReason((prev) => ({ ...prev, [proposal.id]: value }))
                                        }}
                                      >
                                        <option value="">Select reason…</option>
                                        <For each={LOAN_CHANGE_REASONS}>
                                          {(opt) => <option value={opt.value}>{opt.label}</option>}
                                        </For>
                                      </select>
                                    </Show>
                                    <Show
                                      when={!isSplit()}
                                      fallback={<span class="muted">Split via API or MCP</span>}
                                    >
                                      <Button
                                        variant={busy() === `accept:${proposal.id}` ? "loading" : "contrast"}
                                        size="small"
                                        disabled={acceptDisabled()}
                                        onClick={onAccept}
                                      >
                                        Accept
                                      </Button>
                                    </Show>
                                    <Button
                                      variant={busy() === `reject:${proposal.id}` ? "loading" : "ghost-muted"}
                                      size="small"
                                      disabled={busy() !== null}
                                      onClick={() => void rejectProposal(proposal)}
                                    >
                                      Reject
                                    </Button>
                                  </div>
                                </div>
                              )
                            }}
                          </For>
                        </div>
                      </Show>
                    </td>
                    <td class="hide-narrow muted nowrap">
                      {accountNameById().get(item.account_id) ?? item.account_id}
                    </td>
                    <td class="num nowrap">{formatMoney(item.amount, item.commodity)}</td>
                    <td class="end">
                      <Show when={showInlineCategory()}>
                        <select
                          class="field-select inbox-select"
                          value=""
                          disabled={busy() !== null}
                          aria-label={`Categorize ${title()}`}
                          onChange={(event) => {
                            const value = event.currentTarget.value
                            event.currentTarget.value = ""
                            void categorizeItem(item, value)
                          }}
                        >
                          <option value="">Categorize…</option>
                          <For each={optionsFor(item)}>
                            {(opt) => <option value={opt.id}>{opt.label}</option>}
                          </For>
                        </select>
                      </Show>
                    </td>
                  </tr>
                )
              }}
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
