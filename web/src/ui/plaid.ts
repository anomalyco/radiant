// Plaid Link's script loads on demand, from the only third-party origin the CSP allows.

interface PlaidHandler {
  open: () => void
  destroy: () => void
}

interface PlaidLink {
  create: (options: {
    token: string
    receivedRedirectUri?: string
    onSuccess: (publicToken: string) => void
    onExit?: (error: unknown) => void
  }) => PlaidHandler
}

export const PLAID_OAUTH_STORAGE_KEY = "radiant_plaid_oauth"

export interface PlaidOAuthState {
  readonly linkToken: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly mode: "new" | "update"
  readonly connectionId: string | null
  readonly connectToken: string | null
  readonly returnTo: string
}

export function savePlaidOAuth(state: PlaidOAuthState): void {
  try {
    localStorage.setItem(PLAID_OAUTH_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage failures (e.g. private browsing restrictions).
  }
}

export function readPlaidOAuth(): PlaidOAuthState | null {
  try {
    const raw = localStorage.getItem(PLAID_OAUTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PlaidOAuthState> | null
    if (!parsed || typeof parsed !== "object") return null
    if (typeof parsed.linkToken !== "string" || !parsed.linkToken) return null
    if (typeof parsed.workspaceId !== "string" || !parsed.workspaceId) return null
    return {
      linkToken: parsed.linkToken,
      workspaceId: parsed.workspaceId,
      workspaceSlug: typeof parsed.workspaceSlug === "string" ? parsed.workspaceSlug : "",
      mode: parsed.mode === "update" ? "update" : "new",
      connectionId: typeof parsed.connectionId === "string" && parsed.connectionId ? parsed.connectionId : null,
      connectToken: typeof parsed.connectToken === "string" && parsed.connectToken ? parsed.connectToken : null,
      returnTo: typeof parsed.returnTo === "string" ? parsed.returnTo : "",
    }
  } catch {
    return null
  }
}

export function clearPlaidOAuth(): void {
  try {
    localStorage.removeItem(PLAID_OAUTH_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

declare global {
  interface Window {
    Plaid?: PlaidLink
  }
}

let loading: Promise<PlaidLink> | undefined

export function loadPlaid(): Promise<PlaidLink> {
  if (window.Plaid) return Promise.resolve(window.Plaid)
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script")
    script.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js"
    script.async = true
    script.onload = () => (window.Plaid ? resolve(window.Plaid) : reject(new Error("Plaid Link failed to load")))
    script.onerror = () => {
      loading = undefined
      reject(new Error("Plaid Link failed to load"))
    }
    document.head.append(script)
  })
  return loading
}

/** Opens Plaid Link for a token and settles with the public token, or null when the user closes it. */
export async function openPlaid(token: string, receivedRedirectUri?: string): Promise<string | null> {
  const plaid = await loadPlaid()
  return new Promise((resolve, reject) => {
    const handler = plaid.create({
      token,
      ...(receivedRedirectUri ? { receivedRedirectUri } : {}),
      onSuccess: (publicToken) => {
        resolve(publicToken)
        handler.destroy()
      },
      onExit: (error) => {
        handler.destroy()
        if (error && typeof error === "object") {
          const record = error as { display_message?: unknown; error_message?: unknown; error_code?: unknown }
          const message =
            (typeof record.display_message === "string" && record.display_message) ||
            (typeof record.error_message === "string" && record.error_message) ||
            (typeof record.error_code === "string" && record.error_code) ||
            ""
          if (message) {
            reject(new Error(message))
            return
          }
        }
        resolve(null)
      },
    })
    handler.open()
  })
}
