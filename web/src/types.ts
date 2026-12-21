// Shapes the Blood JSON API returns, as far as the pages read them.

export interface Connection {
  readonly workspace_id: string
  readonly id: string
  readonly provider: string
  readonly external_item_id: string
  readonly institution_id: string
  readonly institution_name: string
  readonly status: unknown
  readonly sync_cursor: unknown | null
  readonly sync_dirty: boolean
  readonly sync_leased_until: string | null
  readonly last_synced_at: string | null
  readonly raw_json: string
  readonly created_at: string
  readonly updated_at: string
  readonly disconnected_at: string | null
}

export interface Account {
  readonly id: string
  readonly parent_id: string | null
  readonly name: string
  readonly kind: string
  readonly raw_account_id: string | null
  readonly system_kind: string | null
  readonly description: string | null
  readonly closed: boolean
  readonly book_balance: number
  readonly bank_balance: number | null
  readonly drift: number | null
}

export interface Batch {
  readonly id: string
  readonly source: string
  readonly created_at?: string
  readonly transaction_count: number
  readonly summary?: string | null
}

export interface Member {
  readonly user_id: string
  readonly email: string
  readonly name: string | null
  readonly role: string
  readonly created_at: string
}

export interface ApiToken {
  readonly id: string
  readonly workspace_id: string
  readonly user_id: string
  readonly name: string
  readonly role: string
  readonly expires_at: string | null
  readonly revoked_at: string | null
  readonly created_at: string
}
