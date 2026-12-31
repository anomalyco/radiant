import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { wsApi, wsRead } from "../api"
import type { BootWorkspace } from "../boot"
import { formatAgo } from "../format"
import type { ActivityItem } from "../types"
import { attempt } from "../ui/feedback"

type Props = { workspace: BootWorkspace }

export function Activity(props: Props) {
  const [activity, { refetch }] = createResource(
    () => props.workspace.id,
    (id) => wsRead<{ items: ReadonlyArray<ActivityItem> }>(id, "/activity"),
  )
  const [busy, setBusy] = createSignal<string | null>(null)
  const viewer = () => props.workspace.role === "viewer"

  const itemById = createMemo(() => {
    const map = new Map<string, ActivityItem>()
    for (const item of activity.latest?.items ?? []) map.set(item.id, item)
    return map
  })

  const isRedoAction = (item: ActivityItem): boolean => {
    if (item.kind !== "undo") return false
    const map = itemById()
    const visited = new Set<string>()
    let depth = 0
    let cur: ActivityItem | undefined = item
    while (cur && cur.kind === "undo" && !visited.has(cur.id)) {
      visited.add(cur.id)
      depth += 1
      cur = cur.reverts_id ? map.get(cur.reverts_id) : undefined
    }
    return depth % 2 === 1
  }

  const undo = async (item: ActivityItem) => {
    setBusy(item.id)
    const ok = await attempt(
      () => wsApi(props.workspace.id, `/activity/${encodeURIComponent(item.id)}/undo`, { method: "POST" }),
      isRedoAction(item) ? "Redone" : "Undone",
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
        Every edit and bank sync. Undo any edit that has no conflicting later changes; the bank's data is never touched.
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
            <For each={activity.latest?.items ?? []}>
              {(item) => (
                <tr>
                  <td class="nowrap">
                    <strong>{item.kind}</strong>
                    <Show when={item.kind === "sync" && item.status === "failed"}>
                      {" "}
                      <span class="muted">failed</span>
                    </Show>
                  </td>
                  <td>{item.summary || <span class="faint">—</span>}</td>
                  <td class="num muted">{item.count}</td>
                  <td class="num hide-narrow muted nowrap">{item.created_at ? formatAgo(item.created_at) : <span class="faint">—</span>}</td>
                  <td class="end">
                    <Show when={!viewer() && item.kind !== "sync"}>
                      <Show
                        when={!item.undone_by_id}
                        fallback={<span class="faint">Undone</span>}
                      >
                        <Show
                          when={item.undoable}
                          fallback={
                            <span title={item.undo_blocked_reason ?? "Cannot undo cleanly"}>
                              <Button variant="ghost-muted" size="small" disabled={true}>
                                {isRedoAction(item) ? "Redo" : "Undo"}
                              </Button>
                            </span>
                          }
                        >
                          <Button
                            variant={busy() === item.id ? "loading" : "ghost-muted"}
                            size="small"
                            disabled={busy() !== null}
                            onClick={() => void undo(item)}
                          >
                            {isRedoAction(item) ? "Redo" : "Undo"}
                          </Button>
                        </Show>
                      </Show>
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={!activity.loading && (activity.latest?.items.length ?? 0) === 0}>
          <p class="table-empty">No activity yet</p>
        </Show>
      </div>
    </main>
  )
}
