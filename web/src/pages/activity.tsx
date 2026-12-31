import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatAgo } from "../format"
import type { Batch } from "../types"
import { attempt } from "../ui/feedback"

type Props = { workspace: BootWorkspace }

export function Activity(props: Props) {
  const [batches, { refetch }] = createResource(
    () => props.workspace.id,
    (id) => wsRead<{ batches: ReadonlyArray<Batch> }>(id, "/batches"),
  )
  const [busy, setBusy] = createSignal<string | null>(null)
  const viewer = () => props.workspace.role === "viewer"

  const batchById = createMemo(() => {
    const map = new Map<string, Batch>()
    for (const b of batches.latest?.batches ?? []) map.set(b.id, b)
    return map
  })

  const isRedoAction = (batch: Batch): boolean => {
    if (batch.source !== "undo") return false
    const map = batchById()
    const visited = new Set<string>()
    let depth = 0
    let cur: Batch | undefined = batch
    while (cur && cur.source === "undo" && !visited.has(cur.id)) {
      visited.add(cur.id)
      depth += 1
      cur = cur.reverts_batch_id ? map.get(cur.reverts_batch_id) : undefined
    }
    return depth % 2 === 1
  }

  const undo = async (batch: Batch) => {
    setBusy(batch.id)
    const ok = await attempt(
      () => wsApi(props.workspace.id, `/batches/${encodeURIComponent(batch.id)}/undo`, { method: "POST" }),
      isRedoAction(batch) ? "Redone" : "Undone",
    )
    setBusy(null)
    if (ok) void refetch()
  }

  return (
    <main class="shell fade-in">
      <div class="section-heading">
        <h1 class="page-title">Activity</h1>
      </div>
      <p class="page-lede" style={{ "margin-bottom": "20px" }}>
        Every edit, by you or an agent. Undo any of them, in any order; the bank's data is never touched.
      </p>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Change</th>
              <th scope="col">Summary</th>
              <th scope="col" class="num">
                Rows
              </th>
              <th scope="col" class="num hide-narrow">
                When
              </th>
              <th scope="col" class="end">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={batches.latest?.batches ?? []}>
              {(batch) => (
                <tr>
                  <td class="nowrap">
                    <strong>{batch.source}</strong>
                  </td>
                  <td>{batch.summary ?? <span class="faint">—</span>}</td>
                  <td class="num muted">{batch.entity_count}</td>
                  <td class="num hide-narrow muted nowrap">{batch.created_at ? formatAgo(batch.created_at) : <span class="faint">—</span>}</td>
                  <td class="end">
                    <Show when={!viewer()}>
                      <Show
                        when={!batch.undone_by_batch_id}
                        fallback={<span class="faint">Undone</span>}
                      >
                        <Button
                          variant={busy() === batch.id ? "loading" : "ghost-muted"}
                          size="small"
                          disabled={busy() !== null}
                          onClick={() => void undo(batch)}
                        >
                          {isRedoAction(batch) ? "Redo" : "Undo"}
                        </Button>
                      </Show>
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={!batches.loading && (batches.latest?.batches.length ?? 0) === 0}>
          <p class="table-empty">No changes yet</p>
        </Show>
      </div>
    </main>
  )
}
