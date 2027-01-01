const formatters = new Map<string, Intl.NumberFormat>()

const ISO_CURRENCY = /^[A-Z]{3}$/
const ZERO_DECIMAL = /^-?0+(?:\.0+)?$/
const NEGATIVE_ZERO_FORMATTED = /^-[^1-9]*$/

/** Decimal-string major-unit amount as money, e.g. -$1,234.56, ¥1,000, or 0.5 BTC. */
export const formatMoney = (amount: string | null | undefined, commodity = "USD"): string => {
  if (amount === null || amount === undefined || amount === "") return "—"
  const normalized = ZERO_DECIMAL.test(amount) ? "0" : amount
  const num = Number(normalized)
  if (ISO_CURRENCY.test(commodity)) {
    let found = formatters.get(commodity)
    if (!found) {
      try {
        found = new Intl.NumberFormat("en-US", { style: "currency", currency: commodity })
      } catch (err) {
        if (err instanceof RangeError) return `${normalized} ${commodity}`
        throw err
      }
      formatters.set(commodity, found)
    }
    if (!Number.isFinite(num)) return `${normalized} ${commodity}`
    const dot = normalized.indexOf(".")
    const fracLen = dot === -1 ? 0 : normalized.slice(dot + 1).replace(/0+$/, "").length
    const resolved = found.resolvedOptions()
    const defaultMin = resolved.minimumFractionDigits ?? 0
    const defaultMax = resolved.maximumFractionDigits ?? 2
    let formatter = found
    if (fracLen > defaultMax) {
      const maxFrac = Math.min(fracLen, 10)
      const key = `${commodity}:${maxFrac}`
      let extended = formatters.get(key)
      if (!extended) {
        extended = new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: commodity,
          minimumFractionDigits: defaultMin,
          maximumFractionDigits: maxFrac,
        })
        formatters.set(key, extended)
      }
      formatter = extended
    }
    const formatted = formatter.format(normalized as `${number}`)
    return NEGATIVE_ZERO_FORMATTED.test(formatted) ? formatted.slice(1) : formatted
  }
  const label = commodity.startsWith("unofficial:") ? commodity.slice("unofficial:".length) : commodity
  return `${normalized} ${label}`
}

const dayYearFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })

// Database timestamps read "2026-11-26 04:15:13.788", in UTC.
const utc = (timestamp: string) => new Date(timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`)

/** A timestamp as "Nov 26, 2026". */
export const formatDayYear = (timestamp: string) => dayYearFormat.format(utc(timestamp))

/** A timestamp as "3h ago", or its date after a week. */
export const formatAgo = (timestamp: string | null) => {
  if (!timestamp) return "Never"
  const at = utc(timestamp).getTime()
  const seconds = Math.round((Date.now() - at) / 1000)
  if (seconds < 60) return "just now"
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d ago`
  return dayYearFormat.format(at)
}

/** An account's name with its last four, unless the name already carries them, as Plaid's often do. */
export const accountName = (account: { name: string; nickname: string | null }) => account.nickname ?? account.name
export const accountMask = (account: { name: string; nickname: string | null; mask: string | null }) =>
  account.mask && !accountName(account).includes(account.mask) ? account.mask : null
export const accountLabel = (account: { name: string; nickname: string | null; mask: string | null }) => {
  const mask = accountMask(account)
  return mask ? `${accountName(account)} ••${mask}` : accountName(account)
}

type CategoryNode = { readonly id: string; readonly name: string; readonly parent_id: string | null }

/** A category's full path as "Parent::Child" (or just "Name" when top-level). */
export const formatCategoryName = (category: CategoryNode, byId: ReadonlyMap<string, CategoryNode>): string => {
  const parts = [category.name]
  const seen = new Set<string>([category.id])
  let parentId = category.parent_id
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId)
    if (!parent) break
    seen.add(parent.id)
    parts.unshift(parent.name)
    parentId = parent.parent_id
  }
  return parts.join("::")
}
