import { createSignal, For, onMount, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { wsApi } from "../api"
import type { Boot } from "../boot"
import { boot } from "../state"
import { Frame } from "../ui/frame"
import { clearPlaidOAuth, openPlaid, savePlaidOAuth } from "../ui/plaid"

type Props = { boot: Extract<Boot, { page: "connect" }> }

interface Linked {
  readonly connection_id: string
  readonly provider: string
  readonly institution_id: string
  readonly institution_name: string
  readonly sync: {
    readonly sync_run_id: string
    readonly connection_id: string
    readonly added: number
    readonly modified: number
    readonly removed: number
  }
}

/** The page an agent's connect link opens: it launches Plaid Link straight away, and can connect more banks after. */
export function Connect(props: Props) {
  const [status, setStatus] = createSignal("Opening Plaid Link…")
  const [busy, setBusy] = createSignal(false)
  const [linked, setLinked] = createSignal<ReadonlyArray<Linked>>([])
  const workspace = () => props.boot.workspace
  const update = () => props.boot.mode === "update" && linked().length === 0

  async function launch() {
    setBusy(true)
    setStatus("Opening Plaid Link…")
    try {
      const mode = update() ? "update" : "new"
      const connectionId = update() ? props.boot.itemId : null
      const connectToken = props.boot.mode === "update" && linked().length > 0 ? null : props.boot.connectToken
      const started = await wsApi<{ link_token?: string; PlaidLink?: { link_token: string } }>(workspace().id, "/connections/start", {
        body: { provider: "plaid", mode, connection_id: connectionId },
      })
      const link_token = started.PlaidLink?.link_token ?? started.link_token
      if (!link_token) throw new Error("Server did not return a Plaid link token")
      savePlaidOAuth({
        linkToken: link_token,
        workspaceId: workspace().id,
        workspaceSlug: workspace().slug,
        mode,
        connectionId,
        connectToken,
        returnTo: `${boot.basePath}/w/${encodeURIComponent(workspace().slug)}/accounts`,
      })
      let publicToken: string | null
      try {
        publicToken = await openPlaid(link_token)
      } finally {
        clearPlaidOAuth()
      }
      if (!publicToken) {
        setStatus(linked().length ? "Connect another bank, or go back to your agent." : "Plaid Link closed. Open it again when you're ready.")
        return
      }
      setStatus("Syncing accounts and transactions…")
      const result = await wsApi<Linked>(workspace().id, "/connections/finish", {
        body: {
          provider: "plaid",
          public_token: publicToken,
          ...(connectToken ? { connect_token: connectToken } : {}),
        },
      })
      setLinked([...linked(), result])
      setStatus("Connected. Connect another bank, or go back to your agent.")
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  onMount(() => void launch())

  return (
    <Frame email={props.boot.user.email}>
      <main class="shell narrow fade-in">
        <div class="hero">
          <p class="eyebrow">{workspace().name}</p>
          <h1>{props.boot.mode === "update" ? "Reconnect your bank" : "Connect a bank"}</h1>
          <p>{status()}</p>
          <div class="actions">
            <Button variant={busy() ? "loading" : "contrast"} disabled={busy()} onClick={() => void launch()}>
              {linked().length ? "Connect another bank" : props.boot.mode === "update" ? "Reconnect with Plaid" : "Connect with Plaid"}
            </Button>
            <Button variant="ghost" onClick={() => (location.href = `${boot.basePath}/w/${encodeURIComponent(workspace().slug)}/accounts`)}>
              Open workspace
            </Button>
          </div>
        </div>
        <Show when={linked().length > 0}>
          <ul class="feature-list">
            <For each={linked()}>
              {(item) => (
                <li>
                  <strong>{item.institution_name}</strong>
                  <span>
                    {item.sync.added} transaction{item.sync.added === 1 ? "" : "s"} synced
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </main>
    </Frame>
  )
}
