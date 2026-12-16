import { query } from '../db'
import { minutesIntoDay, todayInTz } from '../engine/dates'
import { metaChargesSince, metaOwed, type MetaOwed } from './meta'
import { supplierPaymentsSince, latestDueByTenant, type SupplierDue } from './supplier'
import { inTransit, type InTransit } from './transactions'
import { PAYOUTS_KEPT } from './readers/shopifyPayments'
import { paidNotLanded, type Deposit } from './landing'
import { pendingSupplierPayments, PAYMENT_DAYS, type BankSupplierPayment } from './supplierPaid'
import { landingSince, metaNotLanded, metaPaidByBanks, type AdDebit, type MetaBilled } from './metaLanding'
import { leftSourceBalance } from './categories'
import { supplierCostSince } from '../engine/pnl'

/**
 * The owner's Finanças: how much money is in his name right now.
 *
 * Money sits in operations (EPOCH, Relay, MOKOO, Airwallex, Wise, …), each
 * with the owner's share. An operation is a list of lines, each one a source
 * of dollars with a sign:
 *
 *   manual            typed by the owner (LION, Hotmart, Contas Paralelas)
 *   pushed            sent by the scheduled task on his PC (Relay, Revolut)
 *   airwallex, wise   read here by the readers (readers/)
 *   shopify_payments  a store's Shopify money: balance + reserve + payouts in flight
 *   balance_estimate  MOKOO's Shopify Balance: last typed value + PAID payouts
 *                     since − what was paid to the supplier since − what Meta
 *                     billed the store's ad accounts since (the card is the
 *                     Balance's; the meta line drops by the same amount)
 *   supplier          the store's debt with the supplier (latest statement) plus
 *                     the cost of the orders placed after it (engine/pnl), −
 *   meta              what Meta has yet to bill the store's ad accounts, plus
 *                     what it billed that the box's banks do not show yet, −
 *   in_transit        transfers between his own accounts still on the way
 *
 *   operation.gross = Σ sign × value      operation.mine = gross × share
 *   total           = Σ operation.mine
 *   guaranteed      = total + entries marked Certo
 *   projection      = total + every entry
 *
 * The day closes at 23:50 Brasília with one point per operation, so each box
 * has its own history.
 */

export const FINANCE_TZ = 'America/Sao_Paulo'
export const CLOSE_MINUTE = 23 * 60 + 50
/**
 * From here the close seals the day even when Meta was not fully read. Before
 * it, an incomplete close is written as 'live' and retried on the next
 * scheduler tick (every 5 minutes), so 23:55 leaves exactly one retry and
 * still guarantees a sealing tick before midnight.
 */
export const SEAL_ANYWAY_MINUTE = 23 * 60 + 55

export type Certainty = 'Certo' | 'Provável' | 'Incerto'
export const CERTAINTIES: Certainty[] = ['Certo', 'Provável', 'Incerto']

export type LineKind = 'manual' | 'pushed' | 'airwallex' | 'wise' | 'shopify_payments'
  | 'balance_estimate' | 'supplier' | 'meta' | 'in_transit'
export const LINE_KINDS: LineKind[] = ['manual', 'pushed', 'airwallex', 'wise', 'shopify_payments', 'balance_estimate', 'supplier', 'meta', 'in_transit']
/** Kinds whose value is a stored reading (typed, pushed or read by a reader). */
export const STORED_KINDS: LineKind[] = ['manual', 'pushed', 'airwallex', 'wise', 'shopify_payments']

export type Freshness = 'ok' | 'old' | 'stale' | 'missing'

export interface FinanceLine {
  id: number
  key: string
  name: string
  kind: LineKind
  sign: 1 | -1
  tenantId: string | null
  /** Value before the sign, USD. null when it was never read. */
  value: number | null
  /** sign × value (0 when missing). */
  signed: number
  /** Owner's part: signed × operation share. */
  mine: number
  /** When the value was read or typed (ISO). */
  at: string | null
  source: string | null
  freshness: Freshness
  /** The latest read failed: why (the value above is the last good one). */
  error: string | null
  /** Breakdown for the screen (payouts, reserve, invoices…). */
  detail: unknown
}

export interface FinanceOperation {
  id: number
  key: string
  name: string
  share: number
  note: string
  gross: number
  mine: number
  lines: FinanceLine[]
}

export interface FinanceEntry {
  id: number
  description: string
  amount: number
  /** YYYY-MM-DD or '' when undated. */
  date: string
  certainty: Certainty
  note: string
}

export interface SnapshotOperation { key: string; name: string; share: number; gross: number; mine: number }

export interface FinanceSnapshot {
  date: string
  total: number
  guaranteed: number | null
  projection: number
  metaOwed: number | null
  /** Per operation; null for points imported from the old Opero Finance. */
  operations: SnapshotOperation[] | null
  source: string
  note: string
}

export interface FinanceTotals { total: number; guaranteed: number; projection: number; metaMine: number }

export interface FinanceState {
  operations: FinanceOperation[]
  entries: FinanceEntry[]
  history: FinanceSnapshot[]
  totals: FinanceTotals
  /** Ad accounts no token could read, and stores with spend in no operation. */
  metaUnread: MetaOwed['unread']
  metaUnassigned: { store: string; owedUsd: number }[]
  metaError: string | null
  /** Meta charges taken off the MOKOO Balance could not all be read (the close retries). */
  metaChargesError: string | null
  today: string
  generatedAt: string
}

export const round2 = (n: number) => Math.round(n * 100) / 100

export function financeToday(now: Date = new Date()): string {
  return todayInTz(FINANCE_TZ, now)
}

// ─── Freshness ────────────────────────────────────────────────────────────────

const HOUR = 3600_000
/** [old after, stale after] in hours, per kind. null = never ages (a fixed value). */
const AGE_LIMITS: Record<LineKind, [number, number] | null> = {
  airwallex: [3, 12],
  wise: [3, 12],
  shopify_payments: [3, 12],
  meta: [3, 12],
  in_transit: null,
  pushed: [9, 26],
  supplier: [30, 60],
  balance_estimate: [8 * 24, 15 * 24],
  manual: null,
}

export function freshness(kind: LineKind, at: string | null, now: Date = new Date()): Freshness {
  if (!at) return 'missing'
  const limits = AGE_LIMITS[kind]
  if (!limits) return 'ok'
  const h = (now.getTime() - Date.parse(at)) / HOUR
  if (h > limits[1]) return 'stale'
  if (h > limits[0]) return 'old'
  return 'ok'
}

// ─── Arithmetic (pure) ────────────────────────────────────────────────────────

export interface RawLine {
  id: number; key: string; name: string; kind: LineKind; sign: 1 | -1; tenantId: string | null
  value: number | null; at: string | null; source: string | null; error: string | null; detail: unknown
}
export interface RawOperation { id: number; key: string; name: string; share: number; note: string; lines: RawLine[] }

export function computeOperations(ops: RawOperation[], now: Date = new Date()): FinanceOperation[] {
  return ops.map(op => {
    const lines: FinanceLine[] = op.lines.map(l => {
      const signed = l.value === null ? 0 : round2(l.sign * l.value)
      return {
        ...l, signed, mine: round2(signed * op.share),
        // a line that failed but has a last good value keeps its age; one that never read is missing
        freshness: freshness(l.kind, l.at, now),
      }
    })
    const gross = round2(lines.reduce((s, l) => s + l.signed, 0))
    return { id: op.id, key: op.key, name: op.name, share: op.share, note: op.note, gross, mine: round2(gross * op.share), lines }
  })
}

export function computeTotals(operations: Pick<FinanceOperation, 'mine' | 'lines'>[], entries: Pick<FinanceEntry, 'amount' | 'certainty'>[]): FinanceTotals {
  const total = round2(operations.reduce((s, o) => s + o.mine, 0))
  const certain = entries.filter(e => e.certainty === 'Certo').reduce((s, e) => s + e.amount, 0)
  const all = entries.reduce((s, e) => s + e.amount, 0)
  const metaMine = round2(operations.reduce((s, o) => s + o.lines.filter(l => l.kind === 'meta').reduce((t, l) => t + l.mine, 0), 0))
  return { total, guaranteed: round2(total + certain), projection: round2(total + all), metaMine }
}

/** A supplier payment inferred between two statements: `from` the earlier one, `at` the later one. */
export interface SupplierPayment { at: string; from?: string; amount: number }

/**
 * MOKOO's Shopify Balance between two typed values: the anchor, plus every
 * PAID payout that was not in the bank yet when it was typed, minus what was
 * paid to the supplier after it, minus what Meta billed after it (`metaCharged`:
 * the store's ad accounts charge the Balance card). Pure, for tests.
 *
 * A supplier payment is only known to sit somewhere between two statements.
 * When that window opened before the anchor (`from` < anchor), the owner may
 * have paid and then typed the Balance: it is not subtracted, only listed in
 * `straddling` for the screen. Payments whose window opens at or after the
 * anchor are subtracted.
 *
 * `truncated`: the payout list is the reader's newest PAYOUTS_KEPT; when it is
 * full and none of it reaches back to the cutoff, older PAID payouts may be
 * missing and the value would come out low.
 */
export function estimateBalance(
  anchor: { amount: number; at: string; includedPayoutIds: string[]; cutoffDate: string },
  payouts: { id: string; status: string; date: string; amount: number }[],
  supplierPaid: SupplierPayment[],
  opts: { payoutsKept?: number; metaCharged?: MetaChargeUsd[] } = {},
): {
  value: number; added: { id: string; date: string; amount: number }[]
  paid: SupplierPayment[]; straddling: SupplierPayment[]; charged: MetaChargeUsd[]; truncated: boolean
} {
  const included = new Set(anchor.includedPayoutIds)
  const added = payouts
    .filter(p => p.status === 'PAID' && p.date > anchor.cutoffDate && !included.has(p.id))
    .map(p => ({ id: p.id, date: p.date, amount: p.amount }))
  const anchorMs = Date.parse(anchor.at)
  const after = supplierPaid.filter(p => p.amount > 0 && Date.parse(p.at) > anchorMs)
  const opensBefore = (p: SupplierPayment) => p.from !== undefined && Date.parse(p.from) < anchorMs
  const paid = after.filter(p => !opensBefore(p))
  const straddling = after.filter(opensBefore)
  const kept = opts.payoutsKept ?? PAYOUTS_KEPT
  const truncated = payouts.length >= kept && payouts.every(p => p.date > anchor.cutoffDate)
  const charged = (opts.metaCharged ?? []).filter(c => c.amountUsd > 0 && Date.parse(c.at) > anchorMs)
  const value = round2(anchor.amount + added.reduce((s, p) => s + p.amount, 0) - paid.reduce((s, p) => s + p.amount, 0)
    - charged.reduce((s, c) => s + c.amountUsd, 0))
  return { value, added, paid, straddling, charged, truncated }
}

/**
 * How far back a pushed bank's movements go, for the paid-not-landed check:
 * the reading's own `txFrom`, else that of the bank's latest reading that had
 * one when the balance is the same (to the cent) — nothing landed in between.
 * null when neither holds. Pure, for tests.
 */
export function bankWindow(
  reading: { amount: number | null; detail: unknown } | null,
  lastWindowed: { amount: number; txFrom: string } | null,
): string | null {
  if (!reading || reading.amount === null) return null
  const own = (reading.detail as { txFrom?: unknown } | null)?.txFrom
  if (typeof own === 'string') return own
  if (lastWindowed && Math.round(lastWindowed.amount * 100) === Math.round(reading.amount * 100)) return lastWindowed.txFrom
  return null
}

/** A Meta charge on the Balance card, in USD. */
export interface MetaChargeUsd { id: string; at: string; amountUsd: number }

const usd = (n: number) => `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// ─── Reads ────────────────────────────────────────────────────────────────────

interface LineRow {
  id: number; operation_id: number; key: string; name: string; kind: LineKind; sign: number; tenant_id: string | null; config: Record<string, unknown>
}

async function loadStructure(): Promise<{ ops: { id: number; key: string; name: string; share: number; note: string }[]; lines: LineRow[] }> {
  const [ops, lines] = await Promise.all([
    query<{ id: number; key: string; name: string; share: number; note: string }>(
      `SELECT id, key, name, share, note FROM finance_operations WHERE archived_at IS NULL ORDER BY position, id`),
    query<LineRow>(
      `SELECT l.id, l.operation_id, l.key, l.name, l.kind, l.sign, l.tenant_id, l.config
         FROM finance_lines l JOIN finance_operations o ON o.id = l.operation_id
        WHERE l.archived_at IS NULL AND o.archived_at IS NULL ORDER BY l.position, l.id`),
  ])
  return { ops: ops.map(o => ({ ...o, share: Number(o.share) })), lines }
}

interface Reading { amount: number | null; source: string; at: string; detail: unknown; error: string | null }

/** Latest good reading and latest reading (which may be an error), per line. */
async function latestReadings(lineIds: number[]): Promise<Map<number, { good: Reading | null; last: Reading | null }>> {
  const out = new Map<number, { good: Reading | null; last: Reading | null }>()
  if (!lineIds.length) return out
  const rows = await query<{ line_id: number; which: string; amount: string | null; source: string; read_at: Date; detail: unknown; error: string | null }>(
    `SELECT * FROM (
       SELECT DISTINCT ON (line_id) line_id, 'good' AS which, amount::text, source, read_at, detail, error
         FROM finance_readings WHERE line_id = ANY($1) AND error IS NULL
        ORDER BY line_id, read_at DESC, id DESC) g
     UNION ALL
     SELECT * FROM (
       SELECT DISTINCT ON (line_id) line_id, 'last' AS which, amount::text, source, read_at, detail, error
         FROM finance_readings WHERE line_id = ANY($1)
        ORDER BY line_id, read_at DESC, id DESC) l`, [lineIds])
  for (const r of rows) {
    const e = out.get(r.line_id) ?? { good: null, last: null }
    const reading: Reading = { amount: r.amount === null ? null : Number(r.amount), source: r.source, at: r.read_at.toISOString(), detail: r.detail, error: r.error }
    if (r.which === 'good') e.good = reading; else e.last = reading
    out.set(r.line_id, e)
  }
  // A bank pushed with its movements (txFrom) and then once without them: payouts and Meta card
  // charges are matched against the movements pushed with each balance, and a newer balance with
  // no movements may hold a deposit or a settled charge no row shows. Keep the last complete
  // reading, if from the last day: the time since is bridged like any older reading.
  const windowed = await query<{ line_id: number; amount: string | null; source: string; read_at: Date; detail: unknown }>(
    `SELECT DISTINCT ON (line_id) line_id, amount::text, source, read_at, detail
       FROM finance_readings WHERE line_id = ANY($1) AND error IS NULL AND detail ? 'txFrom'
      ORDER BY line_id, read_at DESC, id DESC`, [lineIds])
  for (const w of windowed) {
    const e = out.get(w.line_id)
    const good = e?.good
    if (!e || !good || (good.detail as { txFrom?: unknown } | null)?.txFrom) continue
    if (Date.parse(good.at) - w.read_at.getTime() > 24 * 3600_000) continue
    e.good = { amount: w.amount === null ? null : Number(w.amount), source: w.source, at: w.read_at.toISOString(), detail: w.detail, error: null }
  }
  return out
}

export interface ShopifyPaymentsDetail {
  balance: number
  reserve: number
  scheduled: number
  inTransit: number
  payouts: { id: string; status: string; date: string; amount: number }[]
  reserveAt?: string
}

export interface BalanceAnchorDetail {
  includedPayoutIds: string[]
  cutoffDate: string
  /** When the Shopify reading the included payouts came from was taken. */
  paymentsReadAt?: string
  /** That reading was missing or old when the Balance was typed (shown as the line's note). */
  warning?: string
}

async function loadRawOperations(opts: { freshMeta?: boolean } = {}): Promise<{ raw: RawOperation[]; meta: MetaOwed | null; metaError: string | null; metaChargesError: string | null; metaUnassigned: { store: string; owedUsd: number }[] }> {
  const { ops, lines } = await loadStructure()
  const readings = await latestReadings(lines.filter(l => (STORED_KINDS as string[]).includes(l.kind) || l.kind === 'balance_estimate').map(l => l.id))

  const needMeta = lines.some(l => l.kind === 'meta')
  let meta: MetaOwed | null = null
  let metaError: string | null = null
  if (needMeta) {
    try { meta = await metaOwed({ fresh: opts.freshMeta }) } catch (err) {
      console.error('[finance] Meta não lido:', err instanceof Error ? err.message : err)
      metaError = 'Meta não lido agora'
    }
  }
  const supplier: Map<string, SupplierDue> = lines.some(l => l.kind === 'supplier' || l.kind === 'balance_estimate') ? await latestDueByTenant() : new Map()
  const transit: InTransit | null = lines.some(l => l.kind === 'in_transit') ? await inTransit().catch(err => {
    console.error('[finance] trânsito não calculado:', err instanceof Error ? err.message : err)
    return null
  }) : null

  // Shopify payments reading per tenant, for the Balance estimate.
  const paymentsByTenant = new Map<string, ShopifyPaymentsDetail>()
  for (const l of lines) {
    if (l.kind !== 'shopify_payments' || !l.tenant_id) continue
    const d = readings.get(l.id)?.good?.detail as ShopifyPaymentsDetail | undefined
    if (d?.payouts) paymentsByTenant.set(l.tenant_id, d)
  }

  // Shopify deposits into the PC-pushed banks, to tell which PAID payouts have landed
  const bankKeys = lines.filter(l => l.kind === 'pushed').map(l => l.key)
  const deposits: Deposit[] = bankKeys.length ? (await query<{ account_key: string; occurred_at: Date; amt: string; text: string }>(
    `SELECT account_key, occurred_at, COALESCE(amount_usd, amount)::text AS amt, counterparty || ' ' || description AS text
       FROM finance_transactions
      WHERE account_key = ANY($1) AND occurred_at > now() - interval '20 days' AND COALESCE(amount_usd, amount) > 0
        AND (status IS NULL OR lower(status) NOT IN ('canceled', 'cancelled', 'returned', 'failed', 'declined', 'reverted'))`,
    [bankKeys])).map(r => ({ accountKey: r.account_key, occurredAt: r.occurred_at.toISOString(), amountUsd: Number(r.amt), text: r.text })) : []

  // Per pushed bank, its latest good reading that said how far back its movements go (see landPaidPayouts)
  const pushedIds = lines.filter(l => l.kind === 'pushed').map(l => l.id)
  const windowed = new Map<number, { amount: number; txFrom: string }>()
  if (pushedIds.length) {
    const rows = await query<{ line_id: number; amount: string; tx_from: string }>(
      `SELECT DISTINCT ON (line_id) line_id, amount::text, detail->>'txFrom' AS tx_from
         FROM finance_readings
        WHERE line_id = ANY($1) AND error IS NULL AND amount IS NOT NULL AND detail ? 'txFrom'
          AND read_at > now() - interval '10 days'
        ORDER BY line_id, read_at DESC, id DESC`, [pushedIds])
    for (const r of rows) windowed.set(r.line_id, { amount: Number(r.amount), txFrom: r.tx_from })
  }

  // Supplier payments out of the PC-pushed banks (as the categorizer classes them, which the owner can
  // correct on Gastos), for the ones no statement shows yet (supplierPaid.ts). USD only: that is what
  // the bank readings count (Revolut's other-currency pockets are left out of them).
  const debits: BankSupplierPayment[] = bankKeys.length && lines.some(l => l.kind === 'supplier') ? (await query<{ id: string; account_key: string; occurred_at: Date; amt: string; status: string | null; counterparty: string | null; source: string }>(
    `SELECT id::text, account_key, occurred_at, (-amount)::text AS amt, status, counterparty, source
       FROM finance_transactions
      WHERE account_key = ANY($1) AND kind = 'supplier' AND upper(currency) = 'USD' AND amount < 0
        AND occurred_at > now() - make_interval(days => $2)`,
    [bankKeys, PAYMENT_DAYS])).map(r => ({ id: r.id, accountKey: r.account_key, occurredAt: r.occurred_at.toISOString(), amountUsd: Number(r.amt), status: r.status, counterparty: r.counterparty ?? '', counted: leftSourceBalance(r.source, r.status) })) : []

  // Meta charges seen in the PC-pushed banks, to tell which charges have left them (metaLanding.ts)
  const adDebits: AdDebit[] = bankKeys.length && lines.some(l => l.kind === 'meta') ? (await query<{ account_key: string; occurred_at: Date; amt: string; source: string; status: string | null }>(
    `SELECT account_key, occurred_at, (-COALESCE(amount_usd, amount))::text AS amt, source, status
       FROM finance_transactions
      WHERE account_key = ANY($1) AND COALESCE(amount_usd, amount) < 0 AND upper(currency) = 'USD'
        AND occurred_at > now() - interval '30 days'
        AND (COALESCE(counterparty, '') || ' ' || COALESCE(description, '')) ~* '(facebk|facebook|\\mmeta (ads|platforms)\\M|\\mfb ads\\M)'`,
    [bankKeys])).map(r => ({ accountKey: r.account_key, occurredAt: r.occurred_at.toISOString(), amountUsd: Number(r.amt), counted: leftSourceBalance(r.source, r.status) })) : []
  // each debit pays one charge across the whole load (the boxes' meta lines and MOKOO's Balance)
  const usedAdDebits = new Set<AdDebit>()
  // every PC-pushed bank with a good reading, for telling which bank paid a Meta charge
  const pushedBanks = lines.filter(l => l.kind === 'pushed').flatMap(l => {
    const g = readings.get(l.id)?.good
    return g && g.amount !== null ? [{ key: l.key, at: g.at }] : []
  })

  let metaChargesError: string | null = null
  const raw: RawOperation[] = []
  for (const op of ops) {
    const out: RawLine[] = []
    for (const l of lines.filter(x => x.operation_id === op.id)) {
      const base = { id: l.id, key: l.key, name: l.name, kind: l.kind, sign: (l.sign < 0 ? -1 : 1) as 1 | -1, tenantId: l.tenant_id }
      if ((STORED_KINDS as string[]).includes(l.kind)) {
        const r = readings.get(l.id)
        out.push({
          ...base, value: r?.good?.amount ?? null, at: r?.good?.at ?? null, source: r?.good?.source ?? null,
          // show the error only when it is newer than the last good value
          error: r?.last?.error && (!r.good || r.last.at > r.good.at) ? r.last.error : null,
          detail: r?.good?.detail ?? null,
        })
      } else if (l.kind === 'meta') {
        const accounts = meta ? meta.accounts.filter(a => a.tenantId === l.tenant_id) : []
        const unread = meta ? meta.unread.filter(u => u.tenantId === l.tenant_id) : []
        out.push({
          ...base, value: meta ? round2(accounts.reduce((s, a) => s + Math.max(0, a.owedUsd), 0)) : null,
          at: meta?.at ?? null, source: meta ? 'auto' : null,
          error: metaError ?? (unread.length ? `${unread.length} conta(s) de anúncio sem leitura` : null),
          detail: { accounts: accounts.map(a => ({ accountId: a.accountId, name: a.name, owedUsd: a.owedUsd, status: a.status })), unread },
        })
      } else if (l.kind === 'supplier') {
        const due = l.tenant_id ? supplier.get(l.tenant_id) : undefined
        // a credit left with the supplier is a negative debt: it adds to the box
        const stated = due ? (due.credit > 0 ? -due.credit : due.totalDue) : null
        // the orders placed after the statement, at what the supplier will bill for them, so the
        // day's cost goes in as the orders come in instead of all at once with the next statement
        let accrued: { orders: number; amount: number } | null = null
        let accrualError: string | null = null
        let accrualFailed = false
        if (due) {
          try {
            accrued = await supplierCostSince(due.tenantId, due.ordersAt)
            if (!accrued) accrualError = 'loja sem custos configurados: pedidos depois da cobrança não somados'
          } catch (err) {
            console.error('[finance] custo dos pedidos depois da cobrança não calculado:', err instanceof Error ? err.message : err)
            accrualError = 'custo dos pedidos depois da cobrança não calculado agora'
            accrualFailed = true
          }
        }
        out.push({
          ...base, value: stated === null ? null : round2(stated + (accrued?.amount ?? 0)),
          at: due?.at ?? null, source: due?.source ?? null, error: accrualError,
          detail: due ? { ...due, stated, accruedSince: due.ordersAt, accrualFailed, accruedOrders: accrued?.orders ?? 0, accruedSum: accrued?.amount ?? 0 } : null,
        })
      } else if (l.kind === 'balance_estimate') {
        const anchor = readings.get(l.id)?.good
        const payments = l.tenant_id ? paymentsByTenant.get(l.tenant_id) : undefined
        if (!anchor || anchor.amount === null) {
          out.push({ ...base, value: null, at: null, source: null, error: 'digite o saldo do Balance', detail: null })
          continue
        }
        const ad = (anchor.detail ?? {}) as Partial<BalanceAnchorDetail>
        const paid: SupplierPayment[] = l.tenant_id ? await supplierPaymentsSince(l.tenant_id, anchor.at) : []
        // What Meta billed the store's ad accounts since: it left the Balance. Each
        // charge only up to when that account's owed amount was read, so it sits in
        // exactly one of the two lines (meta line before it, Balance after it).
        const until: Record<string, string> = {}
        for (const a of meta?.accounts ?? []) if (a.tenantId === l.tenant_id && a.readAt) until[a.accountId] = a.readAt
        const billed = l.tenant_id
          ? await metaChargesSince(l.tenant_id, anchor.at, { fresh: opts.freshMeta, until }).catch(err => {
            console.error('[finance] cobranças do Meta não lidas:', err instanceof Error ? err.message : err)
            return null
          })
          : { charges: [], pending: [], unread: [] }
        // a charge a pushed bank already paid (the account billed a Relay or Revolut card, not
        // the Balance card) is in that bank's balance: taking it off the Balance too counts it twice
        const charges = (billed?.charges ?? []).map(c => ({ id: c.id, at: c.at, amountUsd: c.amountUsd }))
        const paidByBank = metaPaidByBanks({ charges, debits: adDebits, banks: pushedBanks, used: usedAdDebits })
        const est = estimateBalance(
          { amount: anchor.amount, at: anchor.at, includedPayoutIds: ad.includedPayoutIds ?? [], cutoffDate: ad.cutoffDate ?? anchor.at.slice(0, 10) },
          payments?.payouts ?? [], paid,
          { metaCharged: charges.filter(c => !paidByBank.has(c.id)) })
        const notes: string[] = []
        if (typeof ad.warning === 'string' && ad.warning) notes.push(ad.warning)
        for (const p of est.straddling) notes.push(`pagamento de ${usd(p.amount)} ao fornecedor entre extratos pode já estar no Balance digitado`)
        const chargesError = !billed ? 'cobranças do Meta sem leitura agora: o que ele cobrou depois do saldo digitado não foi descontado'
          : billed.unread.length ? `cobranças do Meta: ${billed.unread.length} conta(s) sem leitura agora (${billed.unread.map(u => u.reason).join('; ')})` : null
        if (chargesError) metaChargesError = chargesError
        if (billed?.pending.length) notes.push(`${usd(billed.pending.reduce((s, c) => s + c.amountUsd, 0))} cobrado pelo Meta agora há pouco: é descontado daqui quando o valor a cobrar do Meta for relido`)
        const truncated = !!payments && est.truncated
        out.push({
          ...base, value: truncated ? null : est.value, at: anchor.at, source: 'estimate',
          error: !payments ? 'payouts da loja ainda não lidos'
            : truncated ? 'payouts antigos fora da janela: digite o saldo do Balance de novo' : chargesError,
          detail: {
            anchor: { amount: anchor.amount, at: anchor.at, paymentsReadAt: ad.paymentsReadAt ?? null },
            added: est.added, paid: est.paid, straddling: est.straddling, charged: est.charged,
            chargedElsewhere: charges.filter(c => paidByBank.has(c.id)),
            ...(notes.length ? { note: notes.join(' · ') } : {}),
          },
        })
      } else if (l.kind === 'in_transit') {
        // each in-transit line holds the transfers heading to its own operation (config.to)
        const to = typeof l.config?.to === 'string' ? l.config.to : op.key
        const items = transit ? transit.items.filter(i => i.toOperation === to) : []
        out.push({
          ...base, value: transit ? round2(items.reduce((s, i) => s + i.amountUsd, 0)) : null,
          at: transit ? transit.at : null, source: 'auto', error: transit ? null : 'não calculado', detail: { items },
        })
      }
    }
    landPaidPayouts(lines.filter(x => x.operation_id === op.id), out, readings, deposits, windowed)
    await lowerSupplierDebt(lines.filter(x => x.operation_id === op.id), out, readings, debits, supplier)
    const unlandedError = await keepUnlandedMeta(lines.filter(x => x.operation_id === op.id), out, readings, adDebits, usedAdDebits, meta, opts.freshMeta)
    if (unlandedError) metaChargesError = metaChargesError ? `${metaChargesError} · ${unlandedError}` : unlandedError
    raw.push({ ...op, lines: out })
  }

  // Meta spend of stores that sit in no operation: named, never silently dropped.
  const assigned = new Set(lines.filter(l => l.kind === 'meta' && l.tenant_id).map(l => l.tenant_id))
  const unassigned = new Map<string, number>()
  for (const a of meta?.accounts ?? []) if (a.owedUsd > 0 && !assigned.has(a.tenantId)) unassigned.set(a.store, round2((unassigned.get(a.store) ?? 0) + a.owedUsd))
  return { raw, meta, metaError, metaChargesError, metaUnassigned: [...unassigned].map(([store, owedUsd]) => ({ store, owedUsd })) }
}

/**
 * Adds to each Shopify line of a box the payouts already PAID that its banks
 * (PC-pushed lines) do not show yet (see landing.ts). Boxes without a pushed
 * bank (MOKOO's Shopify Balance has its own estimate) are left alone.
 *
 * A bank reading that does not say how far back its movements go borrows the
 * window of that bank's latest reading that did, when both show the same
 * balance: nothing landed in between, so no deposit can be missing.
 */
function landPaidPayouts(
  boxLines: LineRow[], out: RawLine[],
  readings: Map<number, { good: Reading | null; last: Reading | null }>, deposits: Deposit[],
  windowed: Map<number, { amount: number; txFrom: string }> = new Map(),
): void {
  const banks = boxLines.filter(l => l.kind === 'pushed')
  const shops = out.filter(l => l.kind === 'shopify_payments' && l.value !== null)
  if (!banks.length || !shops.length) return
  const bankReadings = banks.map(l => {
    const g = readings.get(l.id)?.good
    return { key: l.key, at: g?.at ?? '', txFrom: bankWindow(g ? { amount: g.amount, detail: g.detail } : null, windowed.get(l.id) ?? null) }
  })
  const keys = new Set(banks.map(l => l.key))
  const res = paidNotLanded({
    banks: bankReadings,
    stores: shops.map(l => ({ lineId: l.id, payouts: ((l.detail as ShopifyPaymentsDetail | null)?.payouts ?? []) })),
    deposits: deposits.filter(d => keys.has(d.accountKey)),
    today: financeToday(new Date()),
  })
  for (const l of shops) {
    const list = res.perLine.get(l.id) ?? []
    const sum = round2(list.reduce((s, p) => s + p.amount, 0))
    if (list.length) l.value = round2(l.value! + sum)
    l.detail = { ...(l.detail as object ?? {}), paidNotLanded: list, paidNotLandedSum: sum, ...(res.note ? { landingNote: res.note } : {}) }
  }
}

/**
 * Takes off a box's supplier debt what its banks already paid the supplier and
 * no statement shows yet (supplierPaid.ts), so a payment moves money from the
 * bank to the debt instead of looking like a loss until the next statement.
 * The bank does not say which store it paid: it comes off the box's debts from
 * the largest down, each to 0, and what is left over (paid more than owed, or
 * nothing owed) goes on the largest line as credit. Same share for every store
 * of a box, so the box total is right either way.
 */
async function lowerSupplierDebt(
  boxLines: LineRow[], out: RawLine[],
  readings: Map<number, { good: Reading | null; last: Reading | null }>, debits: BankSupplierPayment[],
  supplier: Map<string, SupplierDue>,
): Promise<void> {
  const banks = boxLines.filter(l => l.kind === 'pushed')
  if (!banks.length || !boxLines.some(l => l.kind === 'supplier')) return
  const readAt = new Map<string, string>()
  for (const b of banks) { const g = readings.get(b.id)?.good; if (g && g.amount !== null) readAt.set(b.key, g.at) }
  const mine = debits.filter(d => readAt.has(d.accountKey))
  if (!mine.length) return
  const tenants = [...new Set(boxLines.filter(l => l.kind === 'supplier' && l.tenant_id).map(l => l.tenant_id!))]
  const latestAt = tenants.map(t => supplier.get(t)?.at).filter((a): a is string => !!a)
  const since = new Date(Date.now() - (PAYMENT_DAYS + 5) * 86_400_000).toISOString()
  const inferred = (await Promise.all(tenants.map(t => supplierPaymentsSince(t, since)))).flat()
  const pending = pendingSupplierPayments({ payments: mine, readAt, statements: { latestAt, inferred }, now: new Date() })
  const lines = out.filter(l => l.kind === 'supplier' && l.value !== null).sort((a, b) => b.value! - a.value!)
  if (!pending.length || !lines.length) return
  const sum = round2(pending.reduce((s, p) => s + p.amountUsd, 0))
  const payments = pending.map(p => ({ accountKey: p.accountKey, occurredAt: p.occurredAt, amountUsd: p.amountUsd }))
  const take = new Map<RawLine, number>()
  let left = sum
  for (const l of lines) {
    if (left <= 0 || l.value! <= 0) break
    const t = Math.min(l.value!, left)
    take.set(l, t)
    left = round2(left - t)
  }
  if (left > 0) take.set(lines[0], round2((take.get(lines[0]) ?? 0) + left))
  for (const [l, t] of take) {
    l.value = round2(l.value! - t)
    l.detail = { ...(l.detail as object ?? {}), paidPendingSum: round2(t), paidPending: payments, paidPendingBox: sum }
  }
}

/**
 * Keeps on a box's meta lines what Meta already billed but its banks do not
 * show yet (metaLanding.ts), so a charge moves money from the meta line to the
 * bank instead of making the total jump up until the card settles or the PC
 * pushes again. Only boxes whose stores' ads are paid from their PC-pushed
 * banks (Relay, Revolut) have both kinds of line; MOKOO's Balance card is
 * handled by its estimate. Returns why charges could not be read, if so.
 */
async function keepUnlandedMeta(
  boxLines: LineRow[], out: RawLine[],
  readings: Map<number, { good: Reading | null; last: Reading | null }>, debits: AdDebit[], used: Set<AdDebit>,
  meta: MetaOwed | null, fresh?: boolean,
): Promise<string | null> {
  const banks = boxLines.filter(l => l.kind === 'pushed').flatMap(l => {
    const g = readings.get(l.id)?.good
    return g && g.amount !== null ? [{ key: l.key, at: g.at }] : []
  })
  const metaLines = out.filter(l => l.kind === 'meta' && l.tenantId && l.value !== null)
  if (!meta || !banks.length || !metaLines.length) return null
  const since = landingSince(banks, new Date())
  const unread: string[] = []
  const charges: MetaBilled[] = (await Promise.all(metaLines.map(async l => {
    // each charge only up to when its account's owed amount was read (see metaChargesSince)
    const until: Record<string, string> = {}
    for (const a of meta.accounts) if (a.tenantId === l.tenantId && a.readAt) until[a.accountId] = a.readAt
    const billed = await metaChargesSince(l.tenantId!, since, { fresh, until }).catch(err => {
      console.error('[finance] cobranças do Meta não lidas:', err instanceof Error ? err.message : err)
      return null
    })
    if (!billed) { unread.push(l.name); return [] }
    if (billed.unread.length) unread.push(`${l.name}: ${billed.unread.map(u => u.reason).join('; ')}`)
    return billed.charges.map(c => ({ lineId: l.id, id: c.id, at: c.at, currency: c.currency, amountUsd: c.amountUsd }))
  }))).flat()
  const keys = new Set(banks.map(b => b.key))
  const res = metaNotLanded({ charges, debits: debits.filter(d => keys.has(d.accountKey)), banks, since, used })
  for (const l of metaLines) {
    const list = res.get(l.id) ?? []
    if (!list.length) continue
    const sum = round2(list.reduce((s, c) => s + c.amountUsd, 0))
    l.value = round2(l.value! + sum)
    l.detail = { ...(l.detail as object ?? {}), unlanded: list, unlandedSum: sum }
  }
  return unread.length ? `cobranças do Meta sem leitura agora (${unread.join(' · ')}): o que o Meta cobrou e o banco ainda não mostra pode estar fora` : null
}

export async function loadEntries(): Promise<FinanceEntry[]> {
  const rows = await query<{ id: number; description: string; amount: string; due_date: string | null; certainty: Certainty; note: string }>(
    `SELECT id, description, amount::text, to_char(due_date, 'YYYY-MM-DD') AS due_date, certainty, note
       FROM finance_entries ORDER BY due_date NULLS LAST, id`)
  return rows.map(r => ({ id: r.id, description: r.description, amount: Number(r.amount), date: r.due_date ?? '', certainty: r.certainty, note: r.note }))
}

export async function loadHistory(): Promise<FinanceSnapshot[]> {
  const rows = await query<{ day: string; total: string; guaranteed: string | null; projection: string; meta_owed: string | null; operations: SnapshotOperation[] | null; source: string; note: string }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, total::text, guaranteed::text, projection::text, meta_owed::text, operations, source, note
       FROM finance_snapshots ORDER BY day`)
  return rows.map(r => ({
    date: r.day, total: Number(r.total), guaranteed: r.guaranteed === null ? null : Number(r.guaranteed),
    projection: Number(r.projection), metaOwed: r.meta_owed === null ? null : Number(r.meta_owed),
    operations: r.operations, source: r.source, note: r.note,
  }))
}

export async function loadFinance(opts: { freshMeta?: boolean } = {}, now: Date = new Date()): Promise<FinanceState> {
  const [{ raw, meta, metaError, metaChargesError, metaUnassigned }, entries, history] = await Promise.all([loadRawOperations(opts), loadEntries(), loadHistory()])
  const operations = computeOperations(raw, now)
  return {
    operations, entries, history, totals: computeTotals(operations, entries),
    metaUnread: meta?.unread ?? [], metaUnassigned, metaError, metaChargesError,
    today: financeToday(now), generatedAt: now.toISOString(),
  }
}

// ─── Writes ───────────────────────────────────────────────────────────────────

export class FinanceInputError extends Error {}

export function money(v: unknown, field: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n) || Math.abs(n) >= 1e11) throw new FinanceInputError(`${field} inválido`)
  return round2(n)
}

export function text(v: unknown, field: string, max = 200, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new FinanceInputError(`${field} é obrigatório`)
    return ''
  }
  if (typeof v !== 'string') throw new FinanceInputError(`${field} inválido`)
  const t = v.trim()
  if (required && !t) throw new FinanceInputError(`${field} é obrigatório`)
  if (t.length > max) throw new FinanceInputError(`${field} longo demais`)
  return t
}

function dateOrNull(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new FinanceInputError('data inválida')
  }
  return v
}

/** An ISO instant no later than a few minutes from now (a reading cannot come from the future). */
export function instantOrNow(v: unknown, now: Date = new Date()): string {
  if (v === undefined || v === null || v === '') return now.toISOString()
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw new FinanceInputError('horário inválido')
  const t = Date.parse(v)
  if (t > now.getTime() + 10 * 60_000) throw new FinanceInputError('horário no futuro')
  return new Date(t).toISOString()
}

function certainty(v: unknown): Certainty {
  if (v === undefined) return 'Certo'
  if (typeof v === 'string' && (CERTAINTIES as string[]).includes(v)) return v as Certainty
  throw new FinanceInputError('certeza inválida')
}

function share(v: unknown): number {
  const n = typeof v === 'number' ? v : NaN
  if (!Number.isFinite(n) || n <= 0 || n > 1) throw new FinanceInputError('parte inválida (entre 0 e 1)')
  return n
}

function id(v: unknown, field = 'id'): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new FinanceInputError(`${field} inválido`)
  return v
}

function key(v: unknown, field = 'chave'): string {
  if (typeof v !== 'string' || !/^[a-z0-9_.-]{1,60}$/.test(v)) throw new FinanceInputError(`${field} inválida`)
  return v
}

async function lineByKey(k: string): Promise<LineRow> {
  const rows = await query<LineRow>(
    `SELECT l.id, l.operation_id, l.key, l.name, l.kind, l.sign, l.tenant_id, l.config FROM finance_lines l
       JOIN finance_operations o ON o.id = l.operation_id
      WHERE l.key = $1 AND l.archived_at IS NULL AND o.archived_at IS NULL`, [k])
  if (!rows.length) throw new FinanceInputError(`linha ${k} não encontrada`)
  return rows[0]
}

/** Kinds the owner may type; pushed and Airwallex too, as a fallback when a reader is down. */
const TYPEABLE: LineKind[] = ['manual', 'pushed', 'airwallex', 'balance_estimate']
/** Kinds the PC task may push. */
const PUSHABLE: LineKind[] = ['pushed', 'airwallex']

const ANCHOR_SLACK_MS = 10 * 60_000

/**
 * Anchor detail for a newly typed Balance: the payouts already in the bank,
 * by their status at the time the Balance was typed. A Balance typed now
 * refreshes the store's Shopify reading first (the scheduled one may be up
 * to 30 minutes old, and a payout that landed since would be counted twice);
 * then only readings up to the anchor's time (+10 min) are considered, so a
 * backdated Balance does not swallow payouts that landed after it.
 */
async function anchorDetail(line: LineRow, at: string, now: Date = new Date()): Promise<BalanceAnchorDetail> {
  const atMs = Date.parse(at)
  const cutoff = new Date(atMs - 7 * 24 * HOUR).toISOString().slice(0, 10)
  if (!line.tenant_id) return { includedPayoutIds: [], cutoffDate: cutoff }
  if (Math.abs(now.getTime() - atMs) <= ANCHOR_SLACK_MS) {
    try {
      const keys = await query<{ key: string }>(
        `SELECT l.key FROM finance_lines l JOIN finance_operations o ON o.id = l.operation_id
          WHERE l.kind = 'shopify_payments' AND l.tenant_id = $1 AND l.archived_at IS NULL AND o.archived_at IS NULL`, [line.tenant_id])
      if (keys.length) {
        const { runFinanceReaders } = await import('./readers')
        await runFinanceReaders({ only: keys.map(k => k.key) })
      }
    } catch (err) {
      console.error('[finance] payouts não atualizados antes do Balance:', err instanceof Error ? err.message : err)
    }
  }
  const rows = await query<{ detail: ShopifyPaymentsDetail | null; read_at: Date | string }>(
    `SELECT r.detail, r.read_at FROM finance_readings r JOIN finance_lines l ON l.id = r.line_id
      WHERE l.kind = 'shopify_payments' AND l.tenant_id = $1 AND r.error IS NULL
        AND r.read_at <= $2::timestamptz + interval '10 minutes'
      ORDER BY r.read_at DESC, r.id DESC LIMIT 1`, [line.tenant_id, at])
  if (!rows.length) {
    return { includedPayoutIds: [], cutoffDate: cutoff, warning: 'payouts da Shopify sem leitura quando o Balance foi digitado: o estimado pode somar payouts que já estavam nele' }
  }
  const readAt = new Date(rows[0].read_at).toISOString()
  const paid = (rows[0].detail?.payouts ?? []).filter(p => p.status === 'PAID').map(p => p.id)
  const out: BalanceAnchorDetail = { includedPayoutIds: paid, cutoffDate: cutoff, paymentsReadAt: readAt }
  const lagH = (atMs - Date.parse(readAt)) / HOUR
  if (lagH > 1) {
    out.warning = `payouts da Shopify lidos ${Math.round(lagH)}h antes do Balance digitado: um payout que caiu nesse meio pode contar duas vezes`
  }
  return out
}

export interface ReadingInput { key: string; amount: number | null; readAt?: string; detail?: unknown; error?: string | null }

/** Store a reader's (or the PC task's) reading. Errors are kept as rows with amount NULL. */
export async function recordReading(lineId: number, amount: number | null, source: string, opts: { at?: string; detail?: unknown; error?: string | null } = {}): Promise<void> {
  await query(`INSERT INTO finance_readings (line_id, amount, source, read_at, detail, error) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`, [
    lineId, amount, source, opts.at ?? new Date().toISOString(), opts.detail === undefined ? null : JSON.stringify(opts.detail), opts.error ?? null,
  ])
}

/**
 * Apply one change. Returns an optional result for actions that answer with
 * data (a parsed supplier message), and refreshes today's history point.
 */
export async function applyFinanceAction(body: unknown, now: Date = new Date()): Promise<unknown> {
  if (!body || typeof body !== 'object') throw new FinanceInputError('corpo inválido')
  const b = body as Record<string, unknown>
  let result: unknown = undefined
  switch (b.action) {
    case 'setValue': {
      const line = await lineByKey(key(b.lineKey, 'linha'))
      if (!(TYPEABLE as string[]).includes(line.kind)) throw new FinanceInputError('essa linha é automática')
      const amount = money(b.amount, 'valor')
      const at = instantOrNow(b.readAt, now)
      const detail = line.kind === 'balance_estimate' ? await anchorDetail(line, at, now) : { note: text(b.note, 'nota') || undefined }
      await recordReading(line.id, amount, 'manual', { at, detail })
      break
    }
    case 'push': {
      // From the PC task: Relay and Revolut balances (and, optionally, their movements).
      const readings = Array.isArray(b.readings) ? b.readings as Record<string, unknown>[] : []
      if (readings.length > 50) throw new FinanceInputError('leituras demais')
      const accepted: string[] = []
      const rejected: { key: string; reason: string }[] = []
      for (const r of readings) {
        // One bad key must not lose the other balances of the same run.
        let line: LineRow
        try {
          line = await lineByKey(key(r.key, 'linha'))
        } catch (err) {
          rejected.push({ key: String(r.key).slice(0, 60), reason: err instanceof Error ? err.message : 'inválida' })
          continue
        }
        if (!(PUSHABLE as string[]).includes(line.kind)) { rejected.push({ key: line.key, reason: 'não aceita envio' }); continue }
        const at = instantOrNow(r.readAt, now)
        if (r.error) await recordReading(line.id, null, 'pc', { at, error: text(r.error, 'erro', 300) })
        else await recordReading(line.id, money(r.amount, `valor de ${line.key}`), 'pc', { at, detail: r.detail ?? null })
        accepted.push(line.key)
      }
      let transactions = 0
      if (Array.isArray(b.transactions) && b.transactions.length) {
        const { ingestTransactions } = await import('./transactions')
        transactions = await ingestTransactions(b.transactions, 'pc')
      }
      result = { accepted, rejected, transactions }
      break
    }
    case 'parseSupplier': {
      const { parseSupplierText } = await import('./supplier')
      result = await parseSupplierText(text(b.text, 'mensagem', 20_000, true), now)
      return result // nothing saved yet
    }
    case 'addSupplierInvoices': {
      const { saveSupplierInvoices } = await import('./supplier')
      result = await saveSupplierInvoices(b.invoices, now)
      break
    }
    case 'removeSupplierInvoice': {
      const n = await query(`DELETE FROM finance_supplier_invoices WHERE id = $1 RETURNING id`, [id(b.invoiceId)])
      if (!n.length) throw new FinanceInputError('cobrança não encontrada')
      break
    }
    case 'categorize': {
      const { categorizeTransaction } = await import('./transactions')
      await categorizeTransaction(b)
      return undefined // movements do not move the total
    }
    case 'updateOperation': {
      const k = key(b.operationKey, 'operação')
      const sets: string[] = []
      const params: unknown[] = [k]
      if (b.name !== undefined) { params.push(text(b.name, 'nome', 80, true)); sets.push(`name = $${params.length}`) }
      if (b.share !== undefined) { params.push(share(b.share)); sets.push(`share = $${params.length}`) }
      if (b.note !== undefined) { params.push(text(b.note, 'nota')); sets.push(`note = $${params.length}`) }
      if (!sets.length) throw new FinanceInputError('nada para mudar')
      const n = await query(`UPDATE finance_operations SET ${sets.join(', ')} WHERE key = $1 AND archived_at IS NULL RETURNING id`, params)
      if (!n.length) throw new FinanceInputError('operação não encontrada')
      break
    }
    case 'addEntry': {
      await query(`INSERT INTO finance_entries (description, amount, due_date, certainty, note) VALUES ($1, $2, $3, $4, $5)`, [
        text(b.description, 'descrição', 120, true), money(b.amount, 'valor'), dateOrNull(b.date), certainty(b.certainty), text(b.note, 'nota'),
      ])
      break
    }
    case 'updateEntry': {
      const entryId = id(b.entryId)
      const sets: string[] = []
      const params: unknown[] = [entryId]
      if (b.description !== undefined) { params.push(text(b.description, 'descrição', 120, true)); sets.push(`description = $${params.length}`) }
      if (b.amount !== undefined) { params.push(money(b.amount, 'valor')); sets.push(`amount = $${params.length}`) }
      if (b.date !== undefined) { params.push(dateOrNull(b.date)); sets.push(`due_date = $${params.length}`) }
      if (b.certainty !== undefined) { params.push(certainty(b.certainty)); sets.push(`certainty = $${params.length}`) }
      if (b.note !== undefined) { params.push(text(b.note, 'nota')); sets.push(`note = $${params.length}`) }
      if (!sets.length) throw new FinanceInputError('nada para mudar')
      const n = await query(`UPDATE finance_entries SET ${sets.join(', ')} WHERE id = $1 RETURNING id`, params)
      if (!n.length) throw new FinanceInputError('entrada não encontrada')
      break
    }
    case 'removeEntry': {
      const n = await query(`DELETE FROM finance_entries WHERE id = $1 RETURNING id`, [id(b.entryId)])
      if (!n.length) throw new FinanceInputError('entrada não encontrada')
      break
    }
    case 'setNote': {
      const day = dateOrNull(b.date)
      if (!day) throw new FinanceInputError('data inválida')
      const n = await query(`UPDATE finance_snapshots SET note = $2 WHERE day = $1 RETURNING day`, [day, text(b.note, 'nota')])
      if (!n.length) throw new FinanceInputError('não há registro nesse dia')
      return undefined
    }
    default:
      throw new FinanceInputError('ação desconhecida')
  }
  await writeSnapshot(financeToday(now), 'live', {})
  return result
}

// ─── Snapshots and the daily close ────────────────────────────────────────────

/**
 * Write the day's point. `incomplete`: Meta was not fully read (meta_owed is
 * then stored NULL), or the Meta charges taken off the Balance were not, or a
 * supplier line could not add the cost of the orders after its statement. With
 * `provisional`, an 'auto' write of an incomplete state is stored as 'live'
 * instead, so the close is retried.
 */
export async function writeSnapshot(
  day: string, source: 'live' | 'auto', opts: { freshMeta?: boolean; provisional?: boolean } = {},
): Promise<{ totals: FinanceTotals; incomplete: boolean; source: 'live' | 'auto' }> {
  const state = await loadFinance({ freshMeta: opts.freshMeta })
  const metaIncomplete = !!state.metaError || state.metaUnread.length > 0
  // a supplier line that could not add the cost of the orders after its statement (a passing
  // failure) is short by a day's cost: retry the close rather than seal it
  const accrualFailed = state.operations.some(o => o.lines.some(l => l.kind === 'supplier' && (l.detail as { accrualFailed?: boolean } | null)?.accrualFailed))
  const incomplete = metaIncomplete || !!state.metaChargesError || accrualFailed
  const written: 'live' | 'auto' = source === 'auto' && incomplete && opts.provisional ? 'live' : source
  const operations: SnapshotOperation[] = state.operations.map(o => ({ key: o.key, name: o.name, share: o.share, gross: o.gross, mine: o.mine }))
  const detail = {
    lines: state.operations.flatMap(o => o.lines.map(l => ({
      op: o.key, key: l.key, name: l.name, kind: l.kind, value: l.value, signed: l.signed, mine: l.mine, at: l.at, source: l.source, error: l.error,
    }))),
    entries: state.entries.length,
    metaError: state.metaError,
    metaChargesError: state.metaChargesError,
    metaUnread: state.metaUnread.length,
    metaUnassigned: state.metaUnassigned,
  }
  await query(
    `INSERT INTO finance_snapshots (day, total, guaranteed, projection, meta_owed, operations, detail, source, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, now())
     ON CONFLICT (day) DO UPDATE SET
       total = EXCLUDED.total, guaranteed = EXCLUDED.guaranteed, projection = EXCLUDED.projection,
       meta_owed = EXCLUDED.meta_owed, operations = EXCLUDED.operations, detail = EXCLUDED.detail,
       -- once the day is closed it stays 'auto'; a later edit still refreshes the numbers
       source = CASE WHEN finance_snapshots.source = 'auto' THEN 'auto' ELSE EXCLUDED.source END,
       closed_at = now()`,
    [day, state.totals.total, state.totals.guaranteed, state.totals.projection, metaIncomplete ? null : state.totals.metaMine,
      JSON.stringify(operations), JSON.stringify(detail), written],
  )
  return { totals: state.totals, incomplete, source: written }
}

async function closedAlready(day: string): Promise<boolean> {
  const r = await query(`SELECT 1 FROM finance_snapshots WHERE day = $1 AND source = 'auto'`, [day])
  return r.length > 0
}

export async function hasOperations(): Promise<boolean> {
  const r = await query(`SELECT 1 FROM finance_operations WHERE archived_at IS NULL LIMIT 1`)
  return r.length > 0
}

/**
 * The 23:50 close, called by the scheduler every few minutes: does nothing
 * before 23:50 Brasília, when nothing is set up yet, or when the day is
 * already closed. Meta is read fresh; if it is not fully read, the point is
 * written as 'live' and the next tick tries again, until SEAL_ANYWAY_MINUTE,
 * from which the day is sealed with what there is (meta_owed NULL).
 */
export async function closeDayIfDue(now: Date = new Date()): Promise<{ closed: boolean; day: string; totals?: FinanceTotals; incomplete?: boolean }> {
  const day = financeToday(now)
  const minute = minutesIntoDay(FINANCE_TZ, now)
  if (minute < CLOSE_MINUTE) return { closed: false, day }
  if (!(await hasOperations())) return { closed: false, day }
  if (await closedAlready(day)) return { closed: false, day }
  const r = await writeSnapshot(day, 'auto', { freshMeta: true, provisional: minute < SEAL_ANYWAY_MINUTE })
  return { closed: r.source === 'auto', day, totals: r.totals, incomplete: r.incomplete }
}

