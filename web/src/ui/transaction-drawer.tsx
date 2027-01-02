import { createEffect, createMemo, createResource, For, onCleanup, Show } from "solid-js"
import { wsRead } from "../api"
import { formatMoney } from "../format"
import { follow, hrefFor } from "../route"
import type { SourceTransaction, Transaction, TxChangeEntry } from "../types"

type Props = {
  workspaceId: string
  workspaceSlug: string
  workspaceCurrency: string
  transactionId: string | null
  preview?: Transaction | null
  nameById: ReadonlyMap<string, string>
  onClose: () => void
  onSelectTransaction?: (id: string) => void
  onStep?: (delta: -1 | 1) => void
}

type ParsedChange = {
  entry: TxChangeEntry
  kind: string
  logMessage: string | null
  pretty: string
}

const parseChange = (entry: TxChangeEntry): ParsedChange => {
  try {
    const parsed: unknown = JSON.parse(entry.op_json)
    if (typeof parsed === "string") {
      return { entry, kind: parsed, logMessage: null, pretty: parsed }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed as Record<string, unknown>)
      const kind = keys[0] ?? "Change"
      const inner = (parsed as Record<string, unknown>)[kind]
      let logMessage: string | null = null
      if (kind === "Log" && inner && typeof inner === "object" && "message" in inner) {
        const msg = (inner as { message?: unknown }).message
        if (typeof msg === "string") logMessage = msg
      }
      return {
        entry,
        kind,
        logMessage,
        pretty: JSON.stringify(inner ?? parsed, null, 2),
      }
    }
    return { entry, kind: "Change", logMessage: null, pretty: JSON.stringify(parsed, null, 2) }
  } catch {
    return { entry, kind: "Change", logMessage: null, pretty: entry.op_json }
  }
}

const formatTimestamp = (raw: string | null | undefined): string => {
  if (!raw) return "—"
  const iso = raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return raw
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  })
}

const formatUnknown = (val: unknown): string => {
  if (val === null || val === undefined) return "—"
  if (typeof val === "string") return val
  return JSON.stringify(val, null, 2)
}

const sumDecimals = (amounts: ReadonlyArray<string>): string => {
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

export function TransactionDrawer(props: Props) {
  const [detail] = createResource(
    () => (props.transactionId ? { ws: props.workspaceId, id: props.transactionId } : null),
    ({ ws, id }) =>
      wsRead<Transaction>(ws, `/transactions/${encodeURIComponent(id)}?include=postings,changes`),
  )

  const [source] = createResource(
    () => {
      const d = detail()
      if (!d || d.id !== props.transactionId || !d.source_transaction_id) return null
      return { ws: props.workspaceId, id: d.source_transaction_id }
    },
    async ({ ws, id }) => {
      try {
        return await wsRead<SourceTransaction>(ws, `/source/transactions/${encodeURIComponent(id)}`)
      } catch {
        return null
      }
    },
  )

  createEffect(() => {
    if (!props.transactionId) return
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      if (e.key === "Escape") {
        e.preventDefault()
        props.onClose()
      } else if (e.key === "ArrowDown" && props.onStep) {
        e.preventDefault()
        props.onStep(1)
      } else if (e.key === "ArrowUp" && props.onStep) {
        e.preventDefault()
        props.onStep(-1)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  const tx = createMemo<Transaction | null>(() => {
    const id = props.transactionId
    if (!id) return null
    const d = detail.latest
    if (d && d.id === id) return d
    if (props.preview && props.preview.id === id) return props.preview
    return null
  })

  const loadedDetail = createMemo<Transaction | null>(() => {
    const id = props.transactionId
    const d = detail.latest
    return id && d && d.id === id ? d : null
  })

  const parsedChanges = createMemo<ReadonlyArray<ParsedChange>>(() =>
    (loadedDetail()?.changes ?? []).map(parseChange),
  )

  const logEntries = createMemo(() => {
    const fromChanges = parsedChanges()
      .filter((c) => c.logMessage !== null)
      .map((c) => ({
        key: `ch-${c.entry.id}`,
        id: c.entry.id as number | null,
        message: c.logMessage!,
        batch_id: c.entry.batch_id,
        batch_source: c.entry.batch_source as string | null,
        active: c.entry.active,
        created_at: c.entry.created_at,
      }))
    if (loadedDetail()?.changes) return fromChanges
    return (loadedDetail()?.logs ?? []).map((l, idx) => ({
      key: `log-${idx}`,
      id: null,
      message: l.message,
      batch_id: l.batch_id,
      batch_source: null,
      active: true,
      created_at: l.created_at,
    }))
  })

  const postingSums = createMemo(() => {
    const postings = loadedDetail()?.postings ?? []
    const byComm = new Map<string, string[]>()
    for (const p of postings) {
      const list = byComm.get(p.commodity) ?? []
      list.push(p.amount)
      byComm.set(p.commodity, list)
    }
    return Array.from(byComm.entries()).map(([commodity, amounts]) => ({
      commodity,
      sum: sumDecimals(amounts),
    }))
  })

  const labelFor = (id: string | null | undefined) => {
    if (!id) return "—"
    return props.nameById.get(id) ?? id
  }

  const statusText = (t: Transaction) => {
    if (t.deleted_at) return "Deleted"
    if (t.pending) return "Pending"
    return "Posted"
  }

  const categoryText = (t: Transaction) => {
    if (t.splits && t.splits.length > 0) return `Split (${t.splits.length})`
    if (t.transfer) return "Transfer"
    if (t.category_id) return labelFor(t.category_id)
    return "—"
  }

  return (
    <Show when={props.transactionId}>
      <div class="drawer-backdrop" onClick={() => props.onClose()} />
      <aside class="drawer" role="dialog" aria-modal="false" aria-label="Transaction details">
        <header class="drawer-header">
          <div class="drawer-header-main">
            <div class="drawer-eyebrow">
              <span>Transaction</span>
              <Show when={detail.loading}>
                <span class="spinner" role="status" aria-label="Loading details" />
              </Show>
            </div>
            <h2 class="drawer-title">{tx()?.payee || "—"}</h2>
            <Show when={tx()}>
              {(t) => (
                <div class="drawer-amount-row">
                  <strong
                    class="drawer-amount"
                    style={{ color: Number(t().amount) > 0 ? "var(--positive)" : undefined }}
                  >
                    {formatMoney(t().amount, t().commodity)}
                  </strong>
                  <Show when={t().commodity !== props.workspaceCurrency && t().base_amount}>
                    <span class="muted">({formatMoney(t().base_amount, props.workspaceCurrency)})</span>
                  </Show>
                  <span
                    class="drawer-pill"
                    data-tone={t().deleted_at ? "danger" : t().pending ? "warn" : undefined}
                  >
                    {statusText(t())}
                  </span>
                </div>
              )}
            </Show>
          </div>
          <button
            type="button"
            class="drawer-close"
            onClick={() => props.onClose()}
            aria-label="Close drawer"
            title="Close (Esc)"
          >
            ×
          </button>
        </header>

        <div class="drawer-body">
          <Show when={detail.error}>
            <p class="drawer-error">Failed to load transaction details: {String(detail.error)}</p>
          </Show>

          <Show when={tx()}>
            {(t) => {
              const accTarget = () =>
                t().account_id
                  ? {
                      kind: "workspace" as const,
                      slug: props.workspaceSlug,
                      tab: "accounts" as const,
                      accountId: t().account_id!,
                    }
                  : null
              return (
                <>
                  <section class="drawer-section">
                    <h3 class="drawer-section-title">Details</h3>
                    <dl class="drawer-kv">
                      <dt>Date</dt>
                      <dd class="mono">{t().date}</dd>
                      <dt>Account</dt>
                      <dd>
                        <Show when={accTarget()} fallback="—">
                          {(target) => (
                            <a class="row-link" href={hrefFor(target())} onClick={follow(target())}>
                              {labelFor(t().account_id)}
                            </a>
                          )}
                        </Show>
                      </dd>
                      <dt>Category</dt>
                      <dd>{categoryText(t())}</dd>
                      <dt>Commodity</dt>
                      <dd class="mono">{t().commodity}</dd>
                      <Show when={t().base_amount !== null && t().base_amount !== undefined}>
                        <dt>Base amount</dt>
                        <dd class="mono">
                          {formatMoney(t().base_amount, props.workspaceCurrency)} ({props.workspaceCurrency})
                        </dd>
                      </Show>
                      <dt>Notes</dt>
                      <dd class={t().notes ? "" : "muted"}>{t().notes || "—"}</dd>
                      <Show when={t().deleted_at}>
                        <dt>Deleted at</dt>
                        <dd class="mono">{formatTimestamp(t().deleted_at)}</dd>
                      </Show>
                      <dt>ID</dt>
                      <dd class="mono drawer-break">{t().id}</dd>
                      <Show when={loadedDetail()?.external_id}>
                        <dt>External ID</dt>
                        <dd class="mono drawer-break">{loadedDetail()!.external_id}</dd>
                      </Show>
                      <Show when={loadedDetail()?.source_transaction_id}>
                        <dt>Source ID</dt>
                        <dd class="mono drawer-break">{loadedDetail()!.source_transaction_id}</dd>
                      </Show>
                    </dl>
                  </section>

                  <Show when={t().transfer}>
                    {(tr) => (
                      <section class="drawer-section">
                        <h3 class="drawer-section-title">Linked transfer</h3>
                        <dl class="drawer-kv">
                          <dt>Transfer ID</dt>
                          <dd class="mono drawer-break">{tr().transfer_id}</dd>
                          <dt>Counterpart</dt>
                          <dd>{labelFor(tr().counterpart_account_id)}</dd>
                          <Show when={tr().counterpart_transaction_id}>
                            <dt>Other leg</dt>
                            <dd class="mono drawer-break">
                              <Show
                                when={props.onSelectTransaction}
                                fallback={tr().counterpart_transaction_id}
                              >
                                <button
                                  type="button"
                                  class="drawer-link-btn mono"
                                  onClick={() => props.onSelectTransaction!(tr().counterpart_transaction_id!)}
                                >
                                  {tr().counterpart_transaction_id} →
                                </button>
                              </Show>
                            </dd>
                          </Show>
                        </dl>
                      </section>
                    )}
                  </Show>

                  <section class="drawer-section">
                    <div class="drawer-section-head">
                      <h3 class="drawer-section-title">Postings</h3>
                      <Show when={loadedDetail()?.postings}>
                        {(ps) => <span class="drawer-count">{ps().length}</span>}
                      </Show>
                    </div>
                    <Show
                      when={loadedDetail()?.postings}
                      fallback={<p class="drawer-empty">Loading postings…</p>}
                    >
                      {(postings) => (
                        <Show
                          when={postings().length > 0}
                          fallback={<p class="drawer-empty">No postings (deleted transaction).</p>}
                        >
                          <div class="drawer-box">
                            <For each={postings()}>
                              {(p) => (
                                <div class="drawer-posting">
                                  <div class="drawer-posting-left">
                                    <div class="drawer-posting-name">
                                      <span>{labelFor(p.account_id)}</span>
                                      <Show when={p.primary}>
                                        <span class="drawer-pill">primary</span>
                                      </Show>
                                    </div>
                                    <div class="drawer-posting-meta mono">
                                      <span>{p.id}</span>
                                      <Show when={p.transfer_id}>
                                        <span> · {p.transfer_id}</span>
                                      </Show>
                                    </div>
                                  </div>
                                  <div
                                    class="drawer-posting-amt"
                                    style={{ color: Number(p.amount) > 0 ? "var(--positive)" : undefined }}
                                  >
                                    {formatMoney(p.amount, p.commodity)}
                                  </div>
                                </div>
                              )}
                            </For>
                            <For each={postingSums()}>
                              {(s) => (
                                <div class="drawer-posting-sum">
                                  <span style={{ color: s.sum === "0" ? "var(--positive)" : "var(--negative)" }}>
                                    {s.sum === "0" ? `Balanced (${s.commodity})` : `Unbalanced (${s.commodity})`}
                                  </span>
                                  <span class="mono">{formatMoney(s.sum, s.commodity)}</span>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      )}
                    </Show>
                  </section>

                  <section class="drawer-section">
                    <div class="drawer-section-head">
                      <h3 class="drawer-section-title">Logs</h3>
                      <Show when={loadedDetail()}>
                        <span class="drawer-count">{logEntries().length}</span>
                      </Show>
                    </div>
                    <Show when={loadedDetail()} fallback={<p class="drawer-empty">Loading logs…</p>}>
                      <Show
                        when={logEntries().length > 0}
                        fallback={<p class="drawer-empty">No log entries for this transaction.</p>}
                      >
                        <ol class="drawer-log-list">
                          <For each={logEntries()}>
                            {(entry) => (
                              <li class="drawer-log-item" data-inactive={!entry.active ? "" : undefined}>
                                <p class="drawer-log-msg">{entry.message}</p>
                                <div class="drawer-log-meta">
                                  <Show when={entry.id !== null}>
                                    <span class="mono">#{entry.id}</span>
                                  </Show>
                                  <Show when={entry.batch_source}>
                                    <span class="drawer-pill">{entry.batch_source}</span>
                                  </Show>
                                  <Show when={!entry.active}>
                                    <span class="drawer-pill" data-tone="warn">undone</span>
                                  </Show>
                                  <span>{formatTimestamp(entry.created_at)}</span>
                                  <span class="mono drawer-break">{entry.batch_id}</span>
                                </div>
                              </li>
                            )}
                          </For>
                        </ol>
                      </Show>
                    </Show>
                  </section>

                  <section class="drawer-section">
                    <div class="drawer-section-head">
                      <h3 class="drawer-section-title">All changes</h3>
                      <Show when={loadedDetail()?.changes}>
                        {(cs) => <span class="drawer-count">{cs().length}</span>}
                      </Show>
                    </div>
                    <Show when={loadedDetail()} fallback={<p class="drawer-empty">Loading changes…</p>}>
                      <Show
                        when={parsedChanges().length > 0}
                        fallback={<p class="drawer-empty">No change rows (projected directly from source).</p>}
                      >
                        <ol class="drawer-change-list">
                          <For each={parsedChanges()}>
                            {(c) => (
                              <li class="drawer-change-item" data-inactive={!c.entry.active ? "" : undefined}>
                                <div class="drawer-change-head">
                                  <span class="mono">#{c.entry.id}</span>
                                  <strong>{c.kind}</strong>
                                  <span class="drawer-pill">{c.entry.batch_source}</span>
                                  <Show when={!c.entry.active}>
                                    <span class="drawer-pill" data-tone="warn">undone</span>
                                  </Show>
                                  <span class="drawer-change-time">{formatTimestamp(c.entry.created_at)}</span>
                                </div>
                                <div class="drawer-change-batch mono drawer-break">{c.entry.batch_id}</div>
                                <pre class="drawer-pre">{c.pretty}</pre>
                              </li>
                            )}
                          </For>
                        </ol>
                      </Show>
                    </Show>
                  </section>

                  <Show when={loadedDetail()?.source_transaction_id}>
                    <section class="drawer-section">
                      <div class="drawer-section-head">
                        <h3 class="drawer-section-title">Source transaction</h3>
                        <Show when={source.loading}>
                          <span class="spinner" role="status" aria-label="Loading source transaction" />
                        </Show>
                      </div>
                      <Show
                        when={source()}
                        fallback={
                          <Show when={!source.loading}>
                            <p class="drawer-empty">Source transaction unavailable.</p>
                          </Show>
                        }
                      >
                        {(s) => (
                          <dl class="drawer-kv">
                            <dt>Provider</dt>
                            <dd class="mono">{formatUnknown(s().provider)}</dd>
                            <dt>Raw name</dt>
                            <dd class="mono drawer-break">{s().merchant_name_raw ?? "—"}</dd>
                            <dt>Merchant</dt>
                            <dd>{s().merchant_name ?? "—"}</dd>
                            <dt>Merchant ID</dt>
                            <dd class="mono drawer-break">{s().merchant_id ?? "—"}</dd>
                            <dt>Category</dt>
                            <dd class="mono drawer-break">
                              {s().category_detailed ?? s().category_primary ?? "—"}
                              <Show when={s().category_primary && s().category_detailed}>
                                <div class="muted">{s().category_primary}</div>
                              </Show>
                            </dd>
                            <dt>Amount</dt>
                            <dd class="mono">{formatMoney(s().amount, s().currency)} ({s().currency})</dd>
                            <dt>Date</dt>
                            <dd class="mono">{s().date}</dd>
                            <dt>Authorized</dt>
                            <dd class="mono">{s().authorized_date ?? "—"}</dd>
                            <dt>Status</dt>
                            <dd class="mono drawer-break">
                              {typeof s().status === "string" ? (
                                s().status as string
                              ) : (
                                <pre class="drawer-pre">{formatUnknown(s().status)}</pre>
                              )}
                            </dd>
                            <Show when={s().merchant_category_code}>
                              <dt>MCC</dt>
                              <dd class="mono">{s().merchant_category_code}</dd>
                            </Show>
                            <Show when={s().transaction_code}>
                              <dt>Tx code</dt>
                              <dd class="mono">{s().transaction_code}</dd>
                            </Show>
                            <Show when={s().check_number}>
                              <dt>Check #</dt>
                              <dd class="mono">{s().check_number}</dd>
                            </Show>
                            <Show when={s().merchant_website}>
                              <dt>Website</dt>
                              <dd class="drawer-break">{s().merchant_website}</dd>
                            </Show>
                            <dt>External ID</dt>
                            <dd class="mono drawer-break">{s().external_id}</dd>
                            <dt>Source acct</dt>
                            <dd class="mono drawer-break">{s().source_account_id}</dd>
                            <dt>Connection</dt>
                            <dd class="mono drawer-break">{s().connection_id}</dd>
                            <dt>Created</dt>
                            <dd class="mono">{formatTimestamp(s().created_at)}</dd>
                            <dt>Updated</dt>
                            <dd class="mono">{formatTimestamp(s().updated_at)}</dd>
                            <Show when={s().meta}>
                              <dt>Meta</dt>
                              <dd>
                                <pre class="drawer-pre">{formatUnknown(s().meta)}</pre>
                              </dd>
                            </Show>
                          </dl>
                        )}
                      </Show>
                    </section>
                  </Show>
                </>
              )
            }}
          </Show>
        </div>
      </aside>
    </Show>
  )
}