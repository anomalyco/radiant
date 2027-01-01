import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Avatar } from "@opencode/ui/avatar"
import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatAgo } from "../format"
import { navigate } from "../route"
import { boot } from "../state"
import type { Account, ApiToken, CategorizeMode, Member } from "../types"
import { attempt, copy } from "../ui/feedback"
import { CreateWorkspace } from "./app"

type Props = { workspace: BootWorkspace; onWorkspacesChanged: () => Promise<ReadonlyArray<BootWorkspace>> }

export function Settings(props: Props) {
  const admin = () => props.workspace.role === "owner" || props.workspace.role === "admin"
  return (
    <main class="shell fade-in">
      <div class="section-heading">
        <h1 class="page-title">Settings</h1>
      </div>
      <Connect />
      <Members workspace={props.workspace} />
      <Show when={admin()}>
        <Tokens workspace={props.workspace} />
      </Show>
      <Categorization workspace={props.workspace} editable={admin()} onChanged={props.onWorkspacesChanged} />
      <Show when={admin()}>
        <Rename workspace={props.workspace} onChanged={props.onWorkspacesChanged} />
      </Show>
      <section class="section">
        <div class="section-heading">
          <h2>New workspace</h2>
        </div>
        <div class="card">
          <p>Keep a household, a business or someone else's money apart, with its own members.</p>
          <CreateWorkspace
            compact
            onCreated={async (slug) => {
              await props.onWorkspacesChanged()
              navigate({ kind: "workspace", slug, tab: "accounts" })
            }}
          />
        </div>
      </section>
    </main>
  )
}

function Connect() {
  const url = `${boot.baseUrl}/mcp`
  const config = JSON.stringify({ mcp: { servers: { radiant: { type: "remote", url } } } }, null, 2)
  return (
    <section class="section">
      <div class="section-heading">
        <h2>Connect an agent</h2>
      </div>
      <div class="card">
        <p>Add Radiant as a remote MCP server. It signs in with OAuth on first use.</p>
        <div class="secret">
          <code>{url}</code>
          <Button variant="ghost" size="small" icon="copy" onClick={() => void copy(url, "MCP URL copied")}>
            Copy
          </Button>
        </div>
        <pre class="code-block">{config}</pre>
        <div class="actions">
          <Button variant="neutral" size="small" icon="copy" onClick={() => void copy(config, "opencode.json copied")}>
            Copy opencode.json
          </Button>
        </div>
      </div>
    </section>
  )
}

function Members(props: { workspace: BootWorkspace }) {
  const ws = () => props.workspace.id
  const [members] = createResource(ws, (id) => wsRead<ReadonlyArray<Member>>(id, "/members"))

  return (
    <section class="section">
      <div class="section-heading">
        <div class="heading-inline">
          <h2>Members</h2>
          <Badge>{members.latest?.length ?? 0}</Badge>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <tbody>
            <For each={members.latest ?? []}>
              {(member) => (
                <tr>
                  <td>
                    <span class="cell-with-avatar">
                      <Avatar fallback={member.name ?? member.email} size="small" />
                      <span class="cell-title">
                        <strong>{member.name ?? member.email}</strong>
                        <Show when={member.name}>
                          <span>{member.email}</span>
                        </Show>
                      </span>
                    </span>
                  </td>
                  <td class="end">
                    <Badge variant={member.role === "owner" ? "accent" : "neutral"}>{member.role}</Badge>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Tokens(props: { workspace: BootWorkspace }) {
  const ws = () => props.workspace.id
  const [tokens, { refetch }] = createResource(ws, (id) => wsRead<ReadonlyArray<ApiToken>>(id, "/tokens"))
  const [name, setName] = createSignal("")
  const [secret, setSecret] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const live = () => (tokens.latest ?? []).filter((token) => !token.revoked_at)

  const create = async (event: SubmitEvent) => {
    event.preventDefault()
    setBusy(true)
    await attempt(async () => {
      const created = await wsApi<{ token: string }>(ws(), "/tokens", { body: { name: name().trim() || "script", role: "member" } })
      setSecret(created.token)
      setName("")
      void refetch()
    })
    setBusy(false)
  }

  const revoke = async (token: ApiToken) => {
    if (!confirm(`Revoke "${token.name}"? Anything using it stops working.`)) return
    const ok = await attempt(() => wsApi(ws(), `/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" }), "Token revoked")
    if (ok) void refetch()
  }

  return (
    <section class="section">
      <div class="section-heading">
        <h2>API tokens</h2>
        <span class="section-hint">For scripts; agents should use MCP sign-in</span>
      </div>
      <Show when={live().length > 0}>
        <div class="table-scroll" style={{ "margin-bottom": "12px" }}>
          <table class="data-table">
            <tbody>
              <For each={live()}>
                {(token) => (
                  <tr>
                    <td>
                      <span class="cell-title">
                        <strong>{token.name}</strong>
                        <span>Created {formatAgo(token.created_at).toLowerCase()}</span>
                      </span>
                    </td>
                    <td class="end">
                      <Badge variant="subtle">{token.role}</Badge>
                    </td>
                    <td class="end" style={{ width: "1%" }}>
                      <Button variant="ghost-danger" size="small" onClick={() => void revoke(token)}>
                        Revoke
                      </Button>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
      <form class="form-row" onSubmit={create}>
        <div class="grow">
          <TextInput placeholder="Token name, e.g. backup-script" value={name()} onInput={(event) => setName(event.currentTarget.value)} aria-label="Token name" />
        </div>
        <Button type="submit" variant={busy() ? "loading" : "neutral"} disabled={busy()}>
          Create token
        </Button>
      </form>
      <Show when={secret()}>
        {(value) => (
          <div class="stack" style={{ "margin-top": "12px" }}>
            <div class="secret">
              <code>{value()}</code>
              <Button variant="ghost" size="small" icon="copy" onClick={() => void copy(value(), "Token copied")}>
                Copy
              </Button>
            </div>
            <span class="section-hint warning">Shown once. Store it now.</span>
          </div>
        )}
      </Show>
    </section>
  )
}

const CATEGORIZE_MODES: ReadonlyArray<{ value: CategorizeMode; label: string; description: string }> = [
  {
    value: "hands_off",
    label: "Hands off",
    description: "Always picks a category; falls back to your default expense and income categories when unsure.",
  },
  {
    value: "balanced",
    label: "Lightly hands on",
    description: "Auto-categorizes confident matches and leaves confusing ones uncategorized.",
  },
  {
    value: "hands_on",
    label: "More hands on",
    description: "Only auto-categorizes very clear matches so you review the rest.",
  },
]

function Categorization(props: {
  workspace: BootWorkspace
  editable: boolean
  onChanged: () => Promise<ReadonlyArray<BootWorkspace>>
}) {
  const ws = () => props.workspace.id
  const [categories] = createResource(ws, (id) => wsRead<ReadonlyArray<Account>>(id, "/categories"))
  const [mode, setMode] = createSignal<CategorizeMode>(props.workspace.categorize_mode ?? "balanced")
  const [expenseId, setExpenseId] = createSignal(props.workspace.default_expense_category_id ?? "")
  const [incomeId, setIncomeId] = createSignal(props.workspace.default_income_category_id ?? "")
  const [busy, setBusy] = createSignal(false)

  createEffect(() => {
    setMode(props.workspace.categorize_mode ?? "balanced")
    setExpenseId(props.workspace.default_expense_category_id ?? "")
    setIncomeId(props.workspace.default_income_category_id ?? "")
  })

  const options = createMemo(() => {
    const all = categories.latest ?? []
    const byId = new Map(all.map((cat) => [cat.id, cat]))
    const expense: Array<{ id: string; label: string }> = []
    const income: Array<{ id: string; label: string }> = []
    for (const cat of all) {
      if (cat.closed || cat.deleted_at) continue
      const parent = cat.parent_id ? byId.get(cat.parent_id) : undefined
      const label = parent ? `${parent.name} > ${cat.name}` : cat.name
      if (cat.kind === "expense") expense.push({ id: cat.id, label })
      else if (cat.kind === "income") income.push({ id: cat.id, label })
    }
    expense.sort((a, b) => a.label.localeCompare(b.label))
    income.sort((a, b) => a.label.localeCompare(b.label))
    return { expense, income }
  })

  const missingDefaults = () => mode() === "hands_off" && (!expenseId() || !incomeId())

  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (!props.editable || missingDefaults()) return
    setBusy(true)
    const ok = await attempt(
      () =>
        wsApi(props.workspace.id, "", {
          method: "PATCH",
          body: {
            categorize_mode: mode(),
            default_expense_category_id: expenseId() || null,
            default_income_category_id: incomeId() || null,
          },
        }),
      "Categorization settings saved",
    )
    setBusy(false)
    if (ok) await props.onChanged()
  }

  return (
    <section class="section">
      <div class="section-heading">
        <h2>Categorization</h2>
        <Show when={!props.editable}>
          <span class="section-hint">Only owners and admins can edit</span>
        </Show>
      </div>
      <form class="card" onSubmit={save}>
        <div class="mode-list" role="radiogroup" aria-label="Categorization mode">
          <For each={CATEGORIZE_MODES}>
            {(item) => (
              <label
                class="mode-option"
                data-selected={mode() === item.value ? "" : undefined}
                data-disabled={!props.editable || busy() ? "" : undefined}
              >
                <input
                  type="radio"
                  name="categorize_mode"
                  value={item.value}
                  checked={mode() === item.value}
                  disabled={!props.editable || busy()}
                  onChange={() => setMode(item.value)}
                />
                <span class="mode-option-body">
                  <strong>{item.label}</strong>
                  <span>{item.description}</span>
                </span>
              </label>
            )}
          </For>
        </div>
        <Show when={mode() === "hands_off"}>
          <div class="form-row">
            <label class="field-label grow">
              <span>
                Default expense category <span class="muted">(required)</span>
              </span>
              <select
                class="field-select"
                value={expenseId()}
                disabled={!props.editable || busy()}
                onChange={(event) => setExpenseId(event.currentTarget.value)}
                aria-label="Default expense category"
                required
              >
                <option value="">Select an expense category…</option>
                <For each={options().expense}>{(opt) => <option value={opt.id}>{opt.label}</option>}</For>
              </select>
            </label>
            <label class="field-label grow">
              <span>
                Default income category <span class="muted">(required)</span>
              </span>
              <select
                class="field-select"
                value={incomeId()}
                disabled={!props.editable || busy()}
                onChange={(event) => setIncomeId(event.currentTarget.value)}
                aria-label="Default income category"
                required
              >
                <option value="">Select an income category…</option>
                <For each={options().income}>{(opt) => <option value={opt.id}>{opt.label}</option>}</For>
              </select>
            </label>
          </div>
        </Show>
        <Show when={props.editable}>
          <div class="actions">
            <Button type="submit" variant={busy() ? "loading" : "neutral"} disabled={busy() || missingDefaults()}>
              Save
            </Button>
            <Show when={missingDefaults()}>
              <span class="section-hint danger">Choose both a default expense and income category for Hands off mode.</span>
            </Show>
          </div>
        </Show>
      </form>
    </section>
  )
}

function Rename(props: { workspace: BootWorkspace; onChanged: () => Promise<ReadonlyArray<BootWorkspace>> }) {
  const [name, setName] = createSignal(props.workspace.name)
  const [busy, setBusy] = createSignal(false)
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    setBusy(true)
    const ok = await attempt(() => wsApi(props.workspace.id, "", { method: "PATCH", body: { name: name().trim() } }), "Workspace renamed")
    setBusy(false)
    if (ok) await props.onChanged()
  }
  return (
    <section class="section">
      <div class="section-heading">
        <h2>Workspace</h2>
      </div>
      <form class="form-row" onSubmit={save}>
        <div class="grow">
          <TextInput value={name()} onInput={(event) => setName(event.currentTarget.value)} maxLength={120} required aria-label="Workspace name" />
        </div>
        <Button type="submit" variant={busy() ? "loading" : "neutral"} disabled={busy() || name().trim() === props.workspace.name}>
          Rename
        </Button>
      </form>
    </section>
  )
}
