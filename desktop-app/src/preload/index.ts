import { contextBridge, ipcRenderer } from 'electron'

export type StoreStats = {
  tenantId: string; displayName: string; domain: string
  orders: number; revenue: number; cogs: number; fees: number
  fbSpend: number; profit: number; margin: number; configured: boolean
}

export type DailyPoint = { date: string; revenue: number; profit: number; fbSpend: number }
export type Alert = { level: 'error' | 'warning' | 'info'; store: string; message: string }
export type Tenant = { id: string; shopify_domain: string; display_name: string; timezone: string }

// ─── The phone's numbers (/api/mobile) ────────────────────────────────────────
// The screens read these instead of working out dates and sums themselves, so
// a period, a comparison and a total mean here what they mean on the phone.

export type PortfolioPeriod = 'today' | 'yesterday' | '7d' | '14d' | '30d' | '90d' | 'mtd' | 'lastmonth' | 'custom'

/** The engine's P&L for a window (frontend/lib/engine/pnl.ts), as the phone gets it. */
export type PnL = {
  revenue: number; orders: number; units: number
  productCost: number; unitSavings: number; fees: number; shipping: number; perOrderExtras: number
  variableCosts: number; contribution: number
  metaSpend: number; shopSpend: number; adSpend: number; fixedCosts: number
  operatingProfit: number; adjustments: number; cashResult: number
  refunds: number; refundCount: number; chargebacks: number; chargebackFees: number; chargebackCount: number
  margin: number | null; roas: number | null
}

export type PortfolioDay = { date: string; revenue: number; orders: number; adSpend: number; metaSpend: number; operatingProfit: number }

export type PortfolioStore = {
  id: string; name: string; timezone: string; configured: boolean; archived: boolean
  /** Today on the store's own calendar (Hibikura's is Tokyo's). */
  storeToday: string
  /** The store's day is still running in the window, and how far into it the data reaches. */
  partial: boolean; minutesCovered: number
  /** First order on the store's own calendar; null = never sold. */
  firstOrderDate: string | null
  totals: PnL
  comparison: { included: boolean; totals: PnL }
  /** Minutes since the last good order and ad sync (null when unknown). */
  ordersAge: number | null; adsAge: number | null; stale: boolean; failing: boolean
}

export type Portfolio = {
  generatedAt: string
  period: PortfolioPeriod
  range: { from: string; to: string }
  rangeLabel: string
  anchorToday: string
  anchorTimezone: string
  comparison: { from: string; to: string; short: string; full: string; phrase: string; rangeText: string; none: string | null }
  stores: PortfolioStore[]
  /** Day by day over the window, summed over the stores the total counts. */
  daily: PortfolioDay[]
}

export type PortfolioQuery = { period: PortfolioPeriod; store?: string; from?: string; to?: string }

// ─── Finanças (mirrors frontend/lib/finance/core.ts and its modules) ──────────
// The renderer cannot import from frontend/, so the shapes are copied here.
// Change them together with core.ts, supplier.ts, transactions.ts, bridge.ts.

export type Certainty = 'Certo' | 'Provável' | 'Incerto'
export type FinanceLineKind = 'manual' | 'pushed' | 'airwallex' | 'wise' | 'shopify_payments'
  | 'balance_estimate' | 'supplier' | 'meta' | 'in_transit'
export type Freshness = 'ok' | 'old' | 'stale' | 'missing'

export interface FinanceLine {
  id: number
  key: string
  name: string
  kind: FinanceLineKind
  sign: 1 | -1
  tenantId: string | null
  /** Value before the sign, USD; null when never read. */
  value: number | null
  /** sign × value (0 when missing). */
  signed: number
  /** signed × the operation's share. */
  mine: number
  at: string | null
  source: string | null
  freshness: Freshness
  /** The latest read failed (the value is the last good one). */
  error: string | null
  /** Per kind: payouts and reserve, the Balance estimate, invoices, ad accounts… */
  detail: unknown
}
export interface FinanceOperation { id: number; key: string; name: string; share: number; note: string; gross: number; mine: number; lines: FinanceLine[] }
export interface FinanceEntry { id: number; description: string; amount: number; date: string; certainty: Certainty; note: string }
export interface SnapshotOperation { key: string; name: string; share: number; gross: number; mine: number }
export interface FinanceSnapshot {
  date: string; total: number; guaranteed: number | null; projection: number; metaOwed: number | null
  /** Per operation; null for points imported from the old Opero Finance (total only). */
  operations: SnapshotOperation[] | null
  source: string; note: string
}
export interface FinanceTotals { total: number; guaranteed: number; projection: number; metaMine: number }
export interface MetaUnread { accountId: string; store: string; tenantId: string; reason: string }
export interface FinanceState {
  operations: FinanceOperation[]
  entries: FinanceEntry[]
  history: FinanceSnapshot[]
  totals: FinanceTotals
  metaUnread: MetaUnread[]
  metaUnassigned: { store: string; owedUsd: number }[]
  metaError: string | null
  today: string
  generatedAt: string
}
/** A POST answer: the new state, plus data for actions that return some. */
export type FinanceActionAnswer = FinanceState & { result: unknown }

export interface ParsedInvoice {
  label: string; tenantId: string | null; store: string | null; invoiceAt: string
  newOrders: number | null; previousDue: number | null; totalDue: number; raw: string
  /** The reader doubts this statement (credit kept as 0, only new orders, sums that disagree). */
  warning?: string
  /** No WhatsApp date prefix: invoiceAt is the paste time, a guess the owner corrects. */
  undated?: boolean
}
export interface ParsedSupplier { invoices: ParsedInvoice[]; unmatched: string[] }

export interface ExpensesReport {
  month: string
  mine: boolean
  total: number
  groups: { kind: string; category: string; group: 'Pessoal' | 'Empresa'; total: number; count: number; items: { counterparty: string; total: number; count: number }[] }[]
  uncategorized: { id: number; occurredAt: string; amountUsd: number; counterparty: string; description: string; source: string; operation: string | null }[]
  income: { category: string; total: number }[]
  thirdPartyAds: { spent: number; received: number; net: number }
  withdrawals: { total: number; items: { occurredAt: string; amountUsd: number; counterparty: string; operation: string | null; to: 'owner' | 'partner' | null }[] }
  reimbursements: { total: number; count: number }
}

export interface BridgeStep { label: string; amount: number; detail?: string }
export interface BridgeOperation {
  key: string; name: string; share: number; operoProfit: number | null; realChange: number | null; steps: BridgeStep[]; unexplained: number | null
  /** Caveats to show next to the numbers (the total carries every operation's, prefixed by its name). */
  notes?: string[]
}
export interface ProfitBridge {
  /** The window actually compared, aligned to the daily closes. */
  from: string; to: string
  firstSnapshot: string | null; operations: BridgeOperation[]; total: BridgeOperation
  /** What was asked, when the closes moved the window. */
  requested?: { from: string; to: string }
  /** The two closes compared (null when missing). */
  startSnapshot?: string | null
  endSnapshot?: string | null
}

/** One bank the PC read and sent (amount null when it failed). */
export interface BankReading { key: string; amount: number | null; error: string | null }
/** What Atualizar read on this PC and sent to the server. */
export interface BankPushResult {
  ok: boolean
  /** 0 all sent; 2 sent but Revolut failed; 1 nothing sent. */
  code: number
  readings: BankReading[]
  notes: string[]
  /** Why nothing was sent (script missing, timeout, server refused…). */
  error: string | null
  at: string
}

/** The read-only views of /api/mobile/finance besides the state. */
export type FinanceViewQuery =
  | { view: 'expenses'; month: string; mine?: boolean }
  | { view: 'bridge'; from: string; to: string }

contextBridge.exposeInMainWorld('api', {
  testConnection: (): Promise<boolean> => ipcRenderer.invoke('test-connection'),
  getTenants: (): Promise<Tenant[]> => ipcRenderer.invoke('get-tenants'),
  getStoreStats: (tenantId: string, from: string, to: string): Promise<StoreStats> =>
    ipcRenderer.invoke('get-store-stats', tenantId, from, to),
  getAllStoresStats: (from: string, to: string): Promise<StoreStats[]> =>
    ipcRenderer.invoke('get-all-stores-stats', from, to),
  getDailyData: (tenantId: string, days: number): Promise<DailyPoint[]> =>
    ipcRenderer.invoke('get-daily-data', tenantId, days),
  getAlerts: (): Promise<Alert[]> => ipcRenderer.invoke('get-alerts'),
  getPortfolio: (q: PortfolioQuery): Promise<Portfolio> => ipcRenderer.invoke('get-portfolio', q),
  getDailyRange: (tenantId: string, from: string, to: string): Promise<DailyPoint[]> =>
    ipcRenderer.invoke('get-daily-range', tenantId, from, to),
  onNavigate: (cb: (route: string) => void): (() => void) => {
    const h = (_e: unknown, route: string) => cb(route)
    ipcRenderer.on('navigate', h)
    return () => { ipcRenderer.removeListener('navigate', h) }
  },
  getFinance: (fresh?: boolean): Promise<FinanceState> => ipcRenderer.invoke('get-finance', fresh),
  getFinanceExpenses: (month: string, mine: boolean): Promise<ExpensesReport> =>
    ipcRenderer.invoke('get-finance-view', { view: 'expenses', month, mine } satisfies FinanceViewQuery),
  getFinanceBridge: (from: string, to: string): Promise<ProfitBridge> =>
    ipcRenderer.invoke('get-finance-view', { view: 'bridge', from, to } satisfies FinanceViewQuery),
  financeAction: (body: Record<string, unknown>): Promise<FinanceActionAnswer> => ipcRenderer.invoke('finance-action', body),
  // The server answers this one with the preview only ({ result }), no state: nothing is saved.
  parseSupplier: (text: string): Promise<ParsedSupplier> =>
    ipcRenderer.invoke('finance-action', { action: 'parseSupplier', text })
      .then((r: { result?: ParsedSupplier } | null) => r?.result ?? { invoices: [], unmatched: [] }),
  getState: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('get-state'),
  setState: (data: Record<string, unknown>): Promise<void> => ipcRenderer.invoke('set-state', data),
  openUrl: (url: string): Promise<void> => ipcRenderer.invoke('open-url', url),
  refreshCache: (): Promise<void> => ipcRenderer.invoke('refresh-cache'),
  pushBanks: (): Promise<BankPushResult> => ipcRenderer.invoke('push-banks'),
  pushRelay: (): Promise<BankPushResult> => ipcRenderer.invoke('push-relay'),
})

declare global {
  interface Window {
    api: {
      testConnection(): Promise<boolean>
      getTenants(): Promise<Tenant[]>
      getStoreStats(tenantId: string, from: string, to: string): Promise<StoreStats>
      getAllStoresStats(from: string, to: string): Promise<StoreStats[]>
      getDailyData(tenantId: string, days: number): Promise<DailyPoint[]>
      getAlerts(): Promise<Alert[]>
      getPortfolio(q: PortfolioQuery): Promise<Portfolio>
      getDailyRange(tenantId: string, from: string, to: string): Promise<DailyPoint[]>
      onNavigate(cb: (route: string) => void): () => void
      getFinance(fresh?: boolean): Promise<FinanceState>
      getFinanceExpenses(month: string, mine: boolean): Promise<ExpensesReport>
      getFinanceBridge(from: string, to: string): Promise<ProfitBridge>
      financeAction(body: Record<string, unknown>): Promise<FinanceActionAnswer>
      parseSupplier(text: string): Promise<ParsedSupplier>
      getState(): Promise<Record<string, unknown>>
      setState(data: Record<string, unknown>): Promise<void>
      openUrl(url: string): Promise<void>
      refreshCache(): Promise<void>
      /** Revolut and Airwallex, read on this PC and sent (a few seconds). */
      pushBanks(): Promise<BankPushResult>
      /** Relay, read through Claude's connector and sent (a minute or two). */
      pushRelay(): Promise<BankPushResult>
    }
  }
}
