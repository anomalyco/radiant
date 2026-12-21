import { createResource, createSignal, For, Show } from "solid-js"
import { Avatar } from "@opencode/ui/avatar"
import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatAgo, formatMoney } from "../format"
import type { Account, Connection } from "../types"
import { attempt } from "../ui/feedback"
import { openPlaid } from "../ui/plaid"

type Props = { workspace: BootWorkspace }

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

export function Accounts(props: Props) {
  const ws = () => props.workspace.id
  const [connections, { refetch: refetchConnections }] = createResource(ws, (id) => wsRead<ReadonlyArray<Connection>>(id, "/connections"))
  const [accounts, { refetch: refetchAccounts }] = createResource(ws, (id) =>
    wsRead<ReadonlyArray<Account>>(id, "/accounts?include_closed=true"),
  )
  const [busy, setBusy] = createSignal<string | null>(null)
  const admin = () => canEdit(props.workspace.role)

  const refresh = () => {
    void refetchConnections()
    void refetchAccounts()
  }

  const connect = async (mode: "new" | "update", connectionId?: string) => {
    setBusy(connectionId ?? "connect")
    await attempt(async () => {
      const { link_token } = await wsApi<{ link_token: string }>(ws(), "/connections/start", {
        body: { provider: "plaid", mode, connection_id: connectionId ?? null },
      })
      const publicToken = await openPlaid(link_token)
      if (!publicToken) return
      await wsApi(ws(), "/connections/finish", {
        body: { provider: "plaid", public_token: publicToken, connection_id: connectionId ?? null },
      })
      refresh()
    })
    setBusy(null)
  }

  const sync = async (connectionId?: string) => {
    setBusy(connectionId ?? "sync")
    const ok = await attempt(async () => {
      const ids = connectionId ? [connectionId] : (connections.latest ?? []).filter((connection) => !connection.disconnected_at).map((connection) => connection.id)
      for (const id of ids) {
        await wsApi(ws(), `/connections/${encodeURIComponent(id)}/sync`, { method: "POST", body: {} })
      }
    }, "Synced")
    setBusy(null)
    if (ok) refresh()
  }

  const disconnect = async (connection: Connection) => {
    if (!confirm(`Disconnect ${connection.institution_name}? Its accounts stop syncing; history stays.`)) return
    setBusy(connection.id)
    const ok = await attempt(
      () => wsApi(ws(), `/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" }),
      "Disconnected",
    )
    setBusy(null)
    if (ok) refresh()
  }

  const toggle = async (account: Account, included: boolean) => {
    const ok = await attempt(
      () =>
        wsApi(ws(), `/accounts/${encodeURIComponent(account.id)}`, {
          method: "PATCH",
          body: { closed: !included },
        }),
      included ? "Account reopened" : "Account closed",
    )
    if (ok) void refetchAccounts()
  }

  return (
    <main class="shell fade-in">
      <section class="section">
        <div class="section-heading">
          <h1 class="page-title">Accounts</h1>
          <Show when={admin()}>
            <div class="actions">
              <Button variant={busy() === "sync" ? "loading" : "neutral"} size="small" icon="refresh" disabled={busy() !== null} onClick={() => void sync()}>
                Sync all
              </Button>
              <Button variant={busy() === "connect" ? "loading" : "contrast"} size="small" icon="plus" disabled={busy() !== null} onClick={() => void connect("new")}>
                Connect bank
              </Button>
            </div>
          </Show>
        </div>
        <p class="page-lede">Closed accounts keep their history but are left out of totals, queries and SQL.</p>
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
          return (
            <section class="section">
              <div class="section-heading">
                <div class="heading-inline">
                  <Avatar fallback={connection.institution_name} size="small" kind="org" />
                  <h2>{connection.institution_name}</h2>
                  <span class="section-hint">
                    <span class="status-dot" data-tone={healthy() ? undefined : "warn"} />
                    {healthy() ? `Synced ${formatAgo(connection.last_synced_at)}` : statusLabel(connection)}
                  </span>
                </div>
                <Show when={admin()}>
                  <div class="actions">
                    <Show when={!healthy()}>
                      <Button variant="neutral" size="small" disabled={busy() !== null} onClick={() => void connect("update", connection.id)}>
                        Reconnect
                      </Button>
                    </Show>
                    <Button
                      variant={busy() === connection.id ? "loading" : "ghost"}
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
                  Included
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={accounts.latest ?? []}>
                {(account) => (
                  <tr data-dim={account.closed ? "" : undefined}>
                    <td>
                      <span class="cell-title">
                        <strong>{account.name}</strong>
                        <Show when={account.description}>
                          <span>{account.description}</span>
                        </Show>
                      </span>
                    </td>
                    <td class="hide-narrow muted">{account.kind}</td>
                    <td class="num hide-narrow muted">{formatMoney(account.bank_balance, props.workspace.currency)}</td>
                    <td class="num">
                      <strong>{formatMoney(account.book_balance, props.workspace.currency)}</strong>
                    </td>
                    <td class="end">
                      <Switch
                        checked={!account.closed}
                        disabled={!admin() && props.workspace.role !== "member"}
                        onChange={(value) => void toggle(account, value)}
                        hideLabel
                      >
                        Include {account.name}
                      </Switch>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
          <Show when={!accounts.loading && (accounts.latest?.length ?? 0) === 0}>
            <p class="table-empty">No accounts yet</p>
          </Show>
        </div>
      </section>
    </main>
  )
}
