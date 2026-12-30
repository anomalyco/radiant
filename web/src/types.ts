// Shapes the Blood JSON API returns, as far as the pages read them.

export interface Connection {
  readonly workspace_id: string
  readonly id: string
  readonly provider: string
  readonly external_id: string
  readonly institution_id: string
  readonly institution_name: string
  readonly status: unknown
  readonly sync_cursor: unknown | null
  readonly sync_dirty: boolean
  readonly sync_leased_until: string | null
  readonly last_synced_at: string | null
  readonly consent_expires_at: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly disconnected_at: string | null
}

export interface Account {
  readonly id: string
  readonly parent_id: string | null
  readonly name: string
  readonly kind: string
  readonly source_account_id: string | null
  readonly system_kind: string | null
  readonly description: string | null
  readonly closed: boolean
  readonly book_balance: number
  readonly bank_balance: number | null
  readonly drift: number | null
}

export interface TransactionSplit {
  readonly id: string
  readonly account_id: string
  readonly amount: number
  readonly status: string
  readonly transfer_id: string | null
}

export interface TransactionTransfer {
  readonly transfer_id: string
  readonly counterpart_account_id: string | null
  readonly counterpart_transaction_id: string | null
}

export interface Transaction {
  readonly id: string
  readonly split_id: string | null
  readonly date: string
  readonly payee: string | null
  readonly notes: string | null
  readonly pending: boolean
  readonly voided: boolean
  readonly account_id: string | null
  readonly amount: number
  readonly status: string | null
  readonly category_id: string | null
  readonly splits: ReadonlyArray<TransactionSplit> | null
  readonly transfer: TransactionTransfer | null
}

export interface Batch {
  readonly id: string
  readonly seq: number
  readonly source: string
  readonly summary?: string | null
  readonly reverts_batch_id?: string | null
  readonly undone_by_batch_id?: string | null
  readonly entity_count: number
  readonly op_count: number
  readonly created_at?: string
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
