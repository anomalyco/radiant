// Shapes the Blood JSON API returns, as far as the pages read them.

export type CategorizeMode = "hands_off" | "balanced" | "hands_on"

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

export interface CommodityBalance {
  readonly commodity: string
  readonly amount: string
  readonly base_amount?: string | null
}

export interface Account {
  readonly id: string
  readonly parent_id: string | null
  readonly name: string
  readonly kind: string
  readonly subtype?: string | null
  readonly commodity: string | null
  readonly source_account_id: string | null
  readonly system_kind: string | null
  readonly description: string | null
  readonly closed: boolean
  readonly transaction_count?: number
  readonly deleted_at?: string | null
  readonly institution_name?: string | null
  readonly book_balance: string
  readonly base_balance?: string | null
  readonly balances?: ReadonlyArray<CommodityBalance>
  readonly bank_balance: string | null
  readonly bank_currency?: string | null
  readonly drift: string | null
}

export interface TransactionSplit {
  readonly id: string
  readonly account_id: string
  readonly amount: string
  readonly commodity: string
  readonly base_amount?: string | null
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
  readonly deleted_at?: string | null
  readonly account_id: string | null
  readonly amount: string
  readonly commodity: string
  readonly base_amount?: string | null
  readonly category_id: string | null
  readonly splits: ReadonlyArray<TransactionSplit> | null
  readonly transfer: TransactionTransfer | null
  readonly latest_log?: string | null
}

export interface ActivityItem {
  readonly id: string
  readonly kind: "user" | "undo" | "pipeline" | "sync"
  readonly summary: string
  readonly count: number
  readonly undoable: boolean
  readonly undo_blocked_reason?: string | null
  readonly created_at: string
  readonly seq?: number | null
  readonly op_count?: number | null
  readonly reverts_id?: string | null
  readonly undone_by_id?: string | null
  readonly connection_id?: string | null
  readonly institution_name?: string | null
  readonly trigger?: string | null
  readonly status?: string | null
  readonly added_count?: number | null
  readonly modified_count?: number | null
  readonly removed_count?: number | null
  readonly skipped_deleted_count?: number
  readonly error_code?: string | null
  readonly error_message?: string | null
  readonly started_at?: string | null
  readonly finished_at?: string | null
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

export type ProposalKind = "transfer" | "category" | "split" | "loan" | "loan_change"

export type ProposalStatus = "open" | "applied" | "accepted" | "rejected" | "withdrawn"

export type LoanChangeReason = "escrow_changed" | "rate_changed" | "recast" | "one_time" | "other"

export type ProposalPayload =
  | {
      readonly LinkTransfer: {
        readonly from_tx_id: string
        readonly to_tx_id: string
        readonly cross_currency: boolean
      }
    }
  | {
      readonly SetCategory: {
        readonly tx_id: string
        readonly category_id: string | null
      }
    }
  | {
      readonly SplitNeeded: {
        readonly tx_id: string
      }
    }
  | {
      readonly LinkLoanPayment: {
        readonly loan_account_id: string
        readonly credit_tx_id: string
        readonly payment_tx_id: string
        readonly extra_principal: boolean
      }
    }
  | {
      readonly ExplainLoanChange: {
        readonly loan_account_id: string
        readonly credit_tx_id: string
        readonly payment_tx_id: string
        readonly from_total: string
        readonly to_total: string
        readonly suggested_reason: string | null
        readonly suggested_escrow: string | null
        readonly covered_credit_ids: ReadonlyArray<string>
      }
    }

export interface Proposal {
  readonly id: string
  readonly kind: ProposalKind
  readonly status: ProposalStatus
  readonly tx_ids: ReadonlyArray<string>
  readonly payload: ProposalPayload
  readonly evidence: ReadonlyArray<string>
  readonly score: number
  readonly batch_id?: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface InboxItem {
  readonly transaction_id: string
  readonly account_id: string
  readonly date: string
  readonly payee: string | null
  readonly bank_text: string | null
  readonly commodity: string
  readonly amount: string
  readonly pending: boolean
  readonly reasons: ReadonlyArray<string>
  readonly proposals: ReadonlyArray<Proposal>
  readonly latest_log?: string | null
}

export interface InboxResult {
  readonly items: ReadonlyArray<InboxItem>
  readonly total: number
}
