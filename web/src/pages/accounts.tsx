import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Avatar } from "@opencode/ui/avatar"
import { Button } from "@opencode/ui/button"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { accountMask, formatAgo, formatMoney } from "../format"
import { follow, hrefFor } from "../route"
import type { Account, Connection } from "../types"
import { attempt, toastSuccess } from "../ui/feedback"
import { clearPlaidOAuth, openPlaid, savePlaidOAuth } from "../ui/plaid"

type Props = { workspace: BootWorkspace; devMode?: boolean }

interface SourceAccountRef {
  readonly id: string
  readonly connection_id: string
  readonly mask?: string | null
}

interface SyncSummary {
  readonly added?: number
  readonly modified?: number
  readonly removed?: number
}

interface FinishResult {
  readonly institution_name?: string
  readonly sync?: SyncSummary
}

const canEdit = (role: BootWorkspace["role"]) => role === "owner" || role === "admin"

const statusLabel = (connection: Connection) => {
  const raw = connection.status as unknown
  if (typeof raw === "string") return raw
  if (raw && typeof raw === "object") {
    const entries = Object.entries(raw as Record<string, unknown>)
    const entry = entries[0]
    if (!entry) return "unknown"
    const [key, value] = entry
    if (key === "NeedsReauth" || key === "Error") {
      if (value && typeof value === "object") {
        const code = (value as { code?: unknown }).code
        if (typeof code === "string") return code
      }
    }
    return key
  }
  return "unknown"
}

const isLeasedNow = (connection: Connection) => {
  if (!connection.sync_leased_until) return false
  const until = Date.parse(connection.sync_leased_until)
  return Number.isFinite(until) && until > Date.now()
}

export function Accounts(props: Props) {
  const ws = () => props.workspace.id
  const [connections, { refetch: refetchConnections }] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Connection>>(id, "/connections"),
  )
  const [accounts, { refetch: refetchAccounts }] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true&include_deleted=true"),
  )
  const activeAccounts = createMemo(() => (accounts.latest ?? []).filter((a) => !a.deleted_at))
  const deletedAccounts = createMemo(() => (accounts.latest ?? []).filter((a) => Boolean(a.deleted_at)))
  const [sourceAccounts, { refetch: refetchSourceAccounts }] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<SourceAccountRef>>(id, "/source/accounts"),
  )
  const [busy, setBusy] = createSignal<string | null>(null)
  const [statusMessage, setStatusMessage] = createSignal<string | null>(null)
  const [syncingIds, setSyncingIds] = createSignal<ReadonlySet<string>>(new Set())
  const admin = () => canEdit(props.workspace.role)

  const sourceToConnection = createMemo(() => {
    const map = new Map<string, string>()
    for (const raw of sourceAccounts.error ? [] : sourceAccounts.latest ?? []) {
      map.set(raw.id, raw.connection_id)
    }
    return map
  })

  const sourceToMask = createMemo(() => {
    const map = new Map<string, string>()
    for (const raw of sourceAccounts.error ? [] : sourceAccounts.latest ?? []) {
      if (raw.mask) map.set(raw.id, raw.mask)
    }
    return map
  })

  const maskFor = (account: Account) => {
    const mask = account.source_account_id ? sourceToMask().get(account.source_account_id) ?? null : null
    return accountMask({ name: account.name, nickname: null, mask })
  }

  const isConnectionSyncing = (connection: Connection) => syncingIds().has(connection.id) || isLeasedNow(connection)

  const isAccountSyncing = (account: Account) => {
    if (!account.source_account_id) return false
    const active = syncingIds()
    const connId = sourceToConnection().get(account.source_account_id)
    if (!connId) return false
    if (active.has(connId)) return true
    const conn = (connections.error ? [] : connections.latest ?? []).find((c) => c.id === connId)
    return conn ? isLeasedNow(conn) : false
  }

  const refresh = async () => {
    await Promise.all([refetchConnections(), refetchAccounts(), refetchSourceAccounts()])
  }

  const connect = async (mode: "new" | "update", connectionId?: string) => {
    setBusy(connectionId ?? "connect")
    setStatusMessage(mode === "update" ? "Opening Plaid Link to reconnect…" : "Opening Plaid Link…")
    try {
      let finished: FinishResult | undefined
      const ok = await attempt(async () => {
        const started = await wsApi<{ link_token?: string; PlaidLink?: { link_token: string } }>(ws(), "/connections/start", {
          body: { provider: "plaid", mode, connection_id: connectionId ?? null },
        })
        const link_token = started.PlaidLink?.link_token ?? started.link_token
        if (!link_token) throw new Error("Server did not return a Plaid link token")
        savePlaidOAuth({
          linkToken: link_token,
          workspaceId: props.workspace.id,
          workspaceSlug: props.workspace.slug,
          mode,
          connectionId: connectionId ?? null,
          connectToken: null,
          returnTo: `${location.pathname}${location.search}`,
        })
        let publicToken: string | null
        try {
          publicToken = await openPlaid(link_token)
        } finally {
          clearPlaidOAuth()
        }
        if (!publicToken) return
        if (connectionId) setSyncingIds(new Set([connectionId]))
        setStatusMessage("Connecting bank and syncing initial accounts & transactions…")
        finished = await wsApi<FinishResult>(ws(), "/connections/finish", {
          body: { provider: "plaid", public_token: publicToken, connection_id: connectionId ?? null },
        })
        setStatusMessage("Refreshing accounts…")
        await refresh()
      })
      if (ok && finished) {
        const name = finished.institution_name ?? "Bank"
        const added = finished.sync?.added ?? 0
        toastSuccess(added > 0 ? `Connected ${name} (${added} transactions synced)` : `Connected ${name}`)
      }
    } finally {
      setSyncingIds(new Set<string>())
      setStatusMessage(null)
      setBusy(null)
    }
  }

  const sync = async (connectionId?: string) => {
    const activeConns = (connections.latest ?? []).filter((connection) => !connection.disconnected_at)
    const targets = connectionId ? activeConns.filter((c) => c.id === connectionId) : activeConns
    if (targets.length === 0) {
      toastSuccess("No active bank connections to sync")
      return
    }
    setBusy(connectionId ?? "sync")
    const remaining = new Set(targets.map((c) => c.id))
    setSyncingIds(new Set(remaining))
    let totalAdded = 0
    let totalModified = 0
    let totalRemoved = 0
    try {
      const ok = await attempt(async () => {
        for (let i = 0; i < targets.length; i++) {
          const conn = targets[i]!
          setStatusMessage(
            targets.length > 1
              ? `Syncing ${conn.institution_name} (${i + 1}/${targets.length})…`
              : `Syncing ${conn.institution_name}…`,
          )
          const res = await wsApi<SyncSummary>(ws(), `/connections/${encodeURIComponent(conn.id)}/sync`, {
            method: "POST",
            body: {},
          })
          totalAdded += res?.added ?? 0
          totalModified += res?.modified ?? 0
          totalRemoved += res?.removed ?? 0
          remaining.delete(conn.id)
          setSyncingIds(new Set(remaining))
        }
        setStatusMessage("Refreshing accounts…")
        await refresh()
      })
      if (ok) {
        const parts: string[] = []
        if (totalAdded > 0) parts.push(`${totalAdded} added`)
        if (totalModified > 0) parts.push(`${totalModified} updated`)
        if (totalRemoved > 0) parts.push(`${totalRemoved} removed`)
        toastSuccess(parts.length > 0 ? `Synced — ${parts.join(", ")}` : "Synced — already up to date")
      }
    } finally {
      setSyncingIds(new Set<string>())
      setStatusMessage(null)
      setBusy(null)
    }
  }

  const disconnect = async (connection: Connection) => {
    if (!confirm(`Disconnect ${connection.institution_name}? Its accounts stop syncing; history stays.`)) return
    setBusy(connection.id)
    setStatusMessage(`Disconnecting ${connection.institution_name}…`)
    try {
      const ok = await attempt(
        () => wsApi(ws(), `/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" }),
        "Disconnected",
      )
      if (ok) await refresh()
    } finally {
      setStatusMessage(null)
      setBusy(null)
    }
  }

  const resetWorkspace = async () => {
    if (!confirm("Reset this workspace? All bank connections, accounts, and transactions will be wiped (dev mode only).")) return
    setBusy("reset")
    setStatusMessage("Resetting workspace…")
    try {
      const ok = await attempt(() => wsApi(ws(), "/dev/reset", { method: "POST", body: {} }), "Workspace reset")
      if (ok) {
        setStatusMessage("Refreshing accounts…")
        await refresh()
      }
    } finally {
      setStatusMessage(null)
      setBusy(null)
    }
  }

  const deleteAccount = async (account: Account) => {
    const count = account.transaction_count ?? 0
    const noun = count === 1 ? "transaction" : "transactions"
    const msg =
      count > 0 && account.source_account_id
        ? `Delete ${account.name}? This will remove all ${count} existing ${noun} for this account. You can restore it later to start syncing again.`
        : count > 0
          ? `Delete ${account.name}? This will remove all ${count} existing ${noun} for this account.`
          : account.source_account_id
            ? `Delete ${account.name}? It will stop syncing until you restore it.`
            : `Delete ${account.name}?`
    if (!confirm(msg)) return
    const ok = await attempt(
      () => wsApi(ws(), `/accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" }),
      "Account deleted",
    )
    if (ok) await refetchAccounts()
  }

  const restoreAccount = async (account: Account) => {
    const ok = await attempt(
      () => wsApi(ws(), `/accounts/${encodeURIComponent(account.id)}/restore`, { method: "POST", body: {} }),
      "Account restored — sync to reload transactions",
    )
    if (ok) await refetchAccounts()
  }

  return (
    <main class="shell fade-in">
      <section class="section">
        <div class="section-heading">
          <div class="heading-inline">
            <h1 class="page-title">Accounts</h1>
            <Show when={statusMessage()}>
              {(message) => <span class="spinner spinner-lg" role="status" aria-label={message()} title={message()} />}
            </Show>
          </div>
          <Show when={admin()}>
            <div class="actions">
              <Show when={props.devMode}>
                <Button
                  variant={busy() === "reset" ? "loading" : "ghost-danger"}
                  size="small"
                  disabled={busy() !== null}
                  onClick={() => void resetWorkspace()}
                >
                  Reset
                </Button>
              </Show>
              <Button
                variant={busy() === "sync" ? "loading" : "neutral"}
                size="small"
                icon="refresh"
                disabled={busy() !== null}
                onClick={() => void sync()}
              >
                Sync all
              </Button>
              <Button
                variant={busy() === "connect" ? "loading" : "contrast"}
                size="small"
                icon="plus"
                disabled={busy() !== null}
                onClick={() => void connect("new")}
              >
                Connect bank
              </Button>
            </div>
          </Show>
        </div>
        <p class="page-lede">Connected bank accounts and manual accounts. Deleted synced accounts stop syncing until you restore them.</p>
      </section>

      <Show when={(connections.latest?.length ?? 0) === 0 && !connections.loading}>
        <div class="card section">
          <h2>No banks connected yet</h2>
          <p>Connect a bank with Plaid, or ask your agent for a connect link.</p>
        </div>
      </Show>

      <For each={connections.latest ?? []}>
        {(connection) => {
          const healthy = () => statusLabel(connection).toLowerCase() === "healthy"
          const syncing = () => isConnectionSyncing(connection)
          return (
            <section class="section">
              <div class="section-heading">
                <div class="heading-inline">
                  <Avatar fallback={connection.institution_name} size="small" kind="org" />
                  <h2>{connection.institution_name}</h2>
                  <span class="section-hint">
                    <Show
                      when={syncing()}
                      fallback={
                        <>
                          <span class="status-dot" data-tone={healthy() ? undefined : "warn"} />
                          {healthy() ? `Synced ${formatAgo(connection.last_synced_at)}` : statusLabel(connection)}
                        </>
                      }
                    >
                      <span class="spinner" role="status" aria-label={`Syncing ${connection.institution_name}`} title={`Syncing ${connection.institution_name}`} />
                    </Show>
                  </span>
                </div>
                <Show when={admin()}>
                  <div class="actions">
                    <Show when={!healthy() && !syncing()}>
                      <Button variant="neutral" size="small" disabled={busy() !== null} onClick={() => void connect("update", connection.id)}>
                        Reconnect
                      </Button>
                    </Show>
                    <Button
                      variant={busy() === connection.id || syncing() ? "loading" : "ghost"}
                      size="small"
                      disabled={busy() !== null}
                      onClick={() => void sync(connection.id)}
                    >
                      Sync
                    </Button>
                    <Button variant="ghost-danger" size="small" disabled={busy() !== null} onClick={() => void disconnect(connection)}>
                      Disconnect
                    </Button>
                  </div>
                </Show>
              </div>
            </section>
          )
        }}
      </For>

      <section class="section">
        <div class="section-heading">
          <h2>Accounts</h2>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col" class="hide-narrow">
                  Kind
                </th>
                <th scope="col" class="num hide-narrow">
                  Bank balance
                </th>
                <th scope="col" class="num">
                  Book balance
                </th>
                <th scope="col" class="end">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={activeAccounts()}>
                {(account) => {
                  const syncing = () => isAccountSyncing(account)
                  return (
                    <tr data-dim={account.closed ? "" : undefined}>
                      <td>
                        <span class="cell-title">
                          <div class="cell-title-row">
                            <Show
                              when={props.devMode}
                              fallback={<strong>{account.name}</strong>}
                            >
                              <a
                                class="row-link"
                                href={hrefFor({ kind: "workspace", slug: props.workspace.slug, tab: "accounts", accountId: account.id })}
                                onClick={follow({ kind: "workspace", slug: props.workspace.slug, tab: "accounts", accountId: account.id })}
                              >
                                <strong>{account.name}</strong>
                              </a>
                            </Show>
                            <Show when={maskFor(account)}>
                              {(mask) => <span class="mono muted">••{mask()}</span>}
                            </Show>
                            <Show when={syncing()}>
                              <span class="spinner" role="status" aria-label={`Syncing ${account.name}`} title={`Syncing ${account.name}`} />
                            </Show>
                          </div>
                          <Show when={account.description}>
                            <span>{account.description}</span>
                          </Show>
                        </span>
                      </td>
                      <td class="hide-narrow muted">{account.subtype ? account.subtype.replace(/_/g, " ") : account.kind}</td>
                      <td class="num hide-narrow muted">
                        {formatMoney(account.bank_balance, account.bank_currency ?? account.commodity ?? props.workspace.currency)}
                      </td>
                      <td class="num">
                        <strong>{formatMoney(account.book_balance, account.commodity ?? props.workspace.currency)}</strong>
                        <Show when={account.commodity && account.commodity !== props.workspace.currency && account.base_balance}>
                          <span class="muted"> ({formatMoney(account.base_balance, props.workspace.currency)})</span>
                        </Show>
                      </td>
                      <td class="end">
                        <Button
                          variant="ghost-danger"
                          size="small"
                          disabled={!admin() && props.workspace.role !== "member"}
                          onClick={() => void deleteAccount(account)}
                        >
                          Delete
                        </Button>
                      </td>
                    </tr>
                  )
                }}
              </For>
            </tbody>
          </table>
          <Show when={!accounts.loading && activeAccounts().length === 0}>
            <p class="table-empty">{busy() === "connect" ? "Waiting for accounts…" : "No accounts yet"}</p>
          </Show>
        </div>
      </section>

      <Show when={deletedAccounts().length > 0}>
        <section class="section">
          <div class="section-heading">
            <h2>Deleted synced accounts</h2>
          </div>
          <p class="page-lede">Still reported by your bank, but deleted locally and not syncing. Restore one to sync it again.</p>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col" class="hide-narrow">
                    Kind
                  </th>
                  <th scope="col" class="num">
                    Bank balance
                  </th>
                  <th scope="col" class="end">
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={deletedAccounts()}>
                  {(account) => (
                    <tr>
                      <td>
                        <span class="cell-title">
                          <div class="cell-title-row">
                            <strong>{account.name}</strong>
                            <Show when={maskFor(account)}>
                              {(mask) => <span class="mono muted">••{mask()}</span>}
                            </Show>
                          </div>
                          <Show when={account.institution_name}>
                            <span>{account.institution_name}</span>
                          </Show>
                        </span>
                      </td>
                      <td class="hide-narrow muted">{account.subtype ? account.subtype.replace(/_/g, " ") : account.kind}</td>
                      <td class="num muted">
                        {formatMoney(account.bank_balance, account.bank_currency ?? account.commodity ?? props.workspace.currency)}
                      </td>
                      <td class="end">
                        <Button
                          variant="neutral"
                          size="small"
                          disabled={!admin() && props.workspace.role !== "member"}
                          onClick={() => void restoreAccount(account)}
                        >
                          Restore
                        </Button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </section>
      </Show>
    </main>
  )
}