import { createSignal } from "solid-js"
import { boot } from "./state"

// Transactions themselves are read and edited over MCP; the app covers setup: accounts, history and access.
// "transactions" is only exposed in dev mode for quick inspection.
export const TABS = ["accounts", "inbox", "transactions", "categories", "activity", "settings"] as const
export type Tab = (typeof TABS)[number]

export type Route =
  | { readonly kind: "home" }
  | { readonly kind: "plaid-oauth" }
  | { readonly kind: "workspace"; readonly slug: string; readonly tab: Tab; readonly accountId?: string }

function parse(pathname: string, search: string): Route {
  if (pathname.endsWith("/plaid/oauth") && new URLSearchParams(search).has("oauth_state_id")) {
    return { kind: "plaid-oauth" }
  }
  const path = pathname.startsWith(boot.basePath) ? pathname.slice(boot.basePath.length) : pathname
  const parts = path.split("/").filter(Boolean)
  if (parts[0] === "w" && parts[1]) {
    const tab = TABS.find((candidate) => candidate === parts[2]) ?? "accounts"
    const params = new URLSearchParams(search)
    const accountId = tab === "accounts" ? params.get("account") || undefined : undefined
    return { kind: "workspace", slug: decodeURIComponent(parts[1]), tab, accountId }
  }
  return { kind: "home" }
}

const [route, setRoute] = createSignal(parse(location.pathname, location.search))
export { route }

export const hrefFor = (next: Route) => {
  if (next.kind === "home") return `${boot.basePath}/`
  if (next.kind === "plaid-oauth") return `${boot.basePath}/plaid/oauth`
  const base = `${boot.basePath}/w/${encodeURIComponent(next.slug)}${next.tab === "accounts" && !next.accountId ? "" : `/${next.tab}`}`
  if (next.tab === "accounts" && next.accountId) {
    return `${base}?account=${encodeURIComponent(next.accountId)}`
  }
  return base
}

export function navigate(next: Route, options: { replace?: boolean } = {}) {
  const href = hrefFor(next)
  if (options.replace) history.replaceState(null, "", href)
  else history.pushState(null, "", href)
  setRoute(next)
  window.scrollTo({ top: 0 })
}

export function navigateUrl(href: string, options: { replace?: boolean } = {}) {
  const url = new URL(href, location.origin)
  if (options.replace) history.replaceState(null, "", href)
  else history.pushState(null, "", href)
  setRoute(parse(url.pathname, url.search))
  window.scrollTo({ top: 0 })
}

/** An anchor's click handler that routes in place, keeping modified clicks for new tabs. */
export const follow = (next: Route) => (event: MouseEvent) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  navigate(next)
}

window.addEventListener("popstate", () => setRoute(parse(location.pathname, location.search)))