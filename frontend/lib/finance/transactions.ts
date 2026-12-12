import { query } from '../db'
import { todayInTz } from '../engine/dates'
import { usdRate } from '../sync/fx'
import {
  ACCOUNT_RULE_KINDS, CAT, TRANSIT_ARRIVAL_DAYS, TRANSIT_LOOKBACK_DAYS, TX_KINDS, categoryGroup, classifyOne, conversionKey, conversionLoss, counterpartyLabel, countable,
  isTransferMark, leftSourceBalance, matchAccountRule, matchTransfers, operationFromAccountKey, pairWithdrawals,
  parseTxInput, pendingTransfers,
  type CategoryRule, type ClassifiableTx, type ConversionLeg, type IncomingTransfer, type OutgoingTransfer,
  type TransferLeg, type TxInput, type TxKind,
} from './categories'
import { FINANCE_TZ, FinanceInputError, round2, text } from './core'

/**
 * The owner's bank movements: stored once per (source, ext_id), classified by
 * the rules in categories.ts, and read back as the month's expenses and as the
 * money that left one of his accounts and has not landed in the other yet.
 *
 * Rows come from the server readers (Wise, Airwallex, Airwallex card, Revolut)
 * and from the PC task (Relay). A row the owner classified by hand
 * (manual = true) keeps his kind, category and operation forever; a new
 * reading may still update its amount and status.
 *
 * Derived rows: a currency conversion whose sell and buy legs are both stored
 * gets one extra row, source 'fx', with the dollars lost (kind fx). Nothing
 * else in this file treats 'fx' rows as bank movements.
 */

export type { TxInput } from './categories'

export interface InTransitItem { source: string; extId: string; occurredAt: string; amountUsd: number; fromOperation: string; toOperation: string; counterparty: string; description: string }
export interface InTransit { total: number; items: InTransitItem[]; at: string }

export interface ExpenseGroup {
  kind: string
  category: string
  /** 'Pessoal' for the owner's own spending (card by merchant type), 'Empresa' otherwise. */
  group: 'Pessoal' | 'Empresa'
  total: number
  count: number
  items: { counterparty: string; total: number; count: number }[]
}

export interface ExpensesReport {
  month: string
  mine: boolean
  /** Sum of the groups: money spent, positive. */
  total: number
  groups: ExpenseGroup[]
  uncategorized: { id: number; occurredAt: string; amountUsd: number; counterparty: string; description: string; source: string; operation: string | null }[]
  income: { category: string; total: number }[]
  /** Ads run for other companies: card spend, what they paid back, and the difference. */
  thirdPartyAds: { spent: number; received: number; net: number }
  /** Partner withdrawals: shown apart, never as an expense. Gross amounts. */
  withdrawals: { total: number; items: { occurredAt: string; amountUsd: number; counterparty: string; operation: string | null; to: 'owner' | 'partner' | null }[] }
  /** Reimbursements out of shared accounts, gross. */
  reimbursements: { total: number; count: number }
  /** Rows left out because no exchange rate was known for their currency. */
  missingRate: number
}

const MAX_ROWS = 5000
const CHUNK = 200
/** How far back the cross-row passes (incoming legs, conversions) look. */
const CROSS_DAYS = 120
const DAY_MS = 24 * 3600_000

// ─── Shared loads ─────────────────────────────────────────────────────────────

async function loadRules(): Promise<CategoryRule[]> {
  const rows = await query<{ match: string; category: string; kind: string; operation_key: string | null }>(
    `SELECT match, category, kind, operation_key FROM finance_category_rules`)
  return rows.map(r => ({ match: r.match, category: r.category, kind: r.kind, operationKey: r.operation_key }))
}

async function loadShares(): Promise<(op: string | null) => number> {
  const rows = await query<{ key: string; share: string }>(`SELECT key, share::text FROM finance_operations WHERE archived_at IS NULL`)
  const m = new Map(rows.map(r => [r.key, Number(r.share)]))
  return op => (op && m.has(op) ? m.get(op)! : 1)
}

interface TxRow {
  id: string; source: string; ext_id: string; account_key: string; occurred_at: Date
  amount: string; currency: string; amount_usd: string | null; counterparty: string; description: string
  mcc: string | null; raw_category: string | null; status: string | null
  category: string | null; kind: string | null; operation_key: string | null; manual: boolean; raw: unknown
}

const COLS = `id, source, ext_id, account_key, occurred_at, amount::text, currency, amount_usd::text, counterparty, description,
  mcc, raw_category, status, category, kind, operation_key, manual, raw`

const asClassifiable = (r: TxRow): ClassifiableTx => ({
  source: r.source, accountKey: r.account_key, amount: Number(r.amount),
  counterparty: r.counterparty, description: r.description, mcc: r.mcc, rawCategory: r.raw_category,
})

interface Update { id: number; kind: string | null; category: string | null; operationKey: string | null }

/** Set kind and category on non-manual rows in one statement. operationKey null keeps the row's own. */
async function applyUpdates(list: Update[]): Promise<void> {
  for (let i = 0; i < list.length; i += 1000) {
    const part = list.slice(i, i + 1000)
    await query(
      `UPDATE finance_transactions t SET kind = v.kind, category = v.category, operation_key = COALESCE(v.op, t.operation_key)
         FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::text[]) AS kind, unnest($3::text[]) AS category, unnest($4::text[]) AS op) v
        WHERE t.id = v.id AND t.manual = false`,
      [part.map(u => u.id), part.map(u => u.kind), part.map(u => u.category), part.map(u => u.operationKey)])
  }
}

// ─── Ingestion ────────────────────────────────────────────────────────────────

/**
 * Store movements from a reader or the PC task. A malformed body is refused;
 * a single bad row is skipped and counted, so one odd line from a bank never
 * loses the rest. Returns how many rows were stored or updated.
 */
export async function ingestTransactions(list: unknown[], origin: 'pc' | 'server'): Promise<number> {
  return (await ingestTransactionsDetailed(list, origin)).saved
}

export async function ingestTransactionsDetailed(list: unknown, origin: 'pc' | 'server'): Promise<{ saved: number; skipped: number; classified: number }> {
  if (!Array.isArray(list)) throw new FinanceInputError('transações inválidas')
  if (list.length > MAX_ROWS) throw new FinanceInputError('transações demais')

  // last one wins when the same movement comes twice in one body
  const byKey = new Map<string, TxInput>()
  let skipped = 0
  for (const v of list) {
    const tx = parseTxInput(v)
    if (!tx) { skipped++; continue }
    byKey.set(`${tx.source}\u0000${tx.extId}`, tx)
  }
  if (skipped) console.warn(`[finance] ${skipped} movimento(s) ignorado(s) (${origin}): formato inválido`)
  const rows = [...byKey.values()]

  const rates = new Map<string, number | null>()
  const usd = async (tx: TxInput): Promise<number | null> => {
    const day = todayInTz(FINANCE_TZ, new Date(tx.occurredAt))
    const k = `${tx.currency}|${day}`
    if (!rates.has(k)) rates.set(k, await usdRate(tx.currency, day, { fetchMissing: true }))
    const r = rates.get(k)!
    return r === null ? null : round2(tx.amount * r)
  }

  let saved = 0
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK)
    const params: unknown[] = []
    const values: string[] = []
    for (const tx of part) {
      const base = params.length
      params.push(tx.source, tx.extId, tx.accountKey, tx.occurredAt, tx.amount, tx.currency, await usd(tx),
        tx.counterparty ?? '', tx.description ?? '', tx.mcc ?? null, tx.rawCategory ?? null, tx.status ?? null,
        operationFromAccountKey(tx.accountKey), tx.raw === undefined ? null : JSON.stringify(tx.raw))
      // the last column (raw) is JSON text
      values.push(`(${Array.from({ length: 14 }, (_, k) => `$${base + k + 1}${k === 13 ? '::jsonb' : ''}`).join(', ')})`)
    }
    // A changed amount, status or text re-opens the classification (unless the
    // owner set it): it may now pair differently or match another rule.
    const changed = `(t.amount, t.status, t.counterparty, t.description, t.raw_category)
      IS DISTINCT FROM (EXCLUDED.amount, EXCLUDED.status, EXCLUDED.counterparty, EXCLUDED.description, EXCLUDED.raw_category)`
    const res = await query<{ id: string }>(
      `INSERT INTO finance_transactions AS t (source, ext_id, account_key, occurred_at, amount, currency, amount_usd,
         counterparty, description, mcc, raw_category, status, operation_key, raw)
       VALUES ${values.join(', ')}
       ON CONFLICT (source, ext_id) DO UPDATE SET
         account_key = EXCLUDED.account_key, occurred_at = EXCLUDED.occurred_at,
         amount = EXCLUDED.amount, currency = EXCLUDED.currency,
         amount_usd = COALESCE(EXCLUDED.amount_usd, t.amount_usd),
         counterparty = EXCLUDED.counterparty, description = EXCLUDED.description,
         mcc = EXCLUDED.mcc, raw_category = EXCLUDED.raw_category, status = EXCLUDED.status,
         raw = COALESCE(EXCLUDED.raw, t.raw),
         kind          = CASE WHEN t.manual THEN t.kind          WHEN ${changed} THEN NULL                  ELSE t.kind END,
         category      = CASE WHEN t.manual THEN t.category      WHEN ${changed} THEN NULL                  ELSE t.category END,
         operation_key = CASE WHEN t.manual THEN t.operation_key WHEN ${changed} THEN EXCLUDED.operation_key ELSE t.operation_key END
       RETURNING id`, params)
    saved += res.length
  }

  const classified = rows.length ? await classifyPending() : 0
  return { saved, skipped, classified }
}

// ─── Classification ───────────────────────────────────────────────────────────

/**
 * Classify what is still open, then redo the passes that depend on other rows:
 * withdrawal pairing (a partner leg may arrive later than the owner's), the
 * incoming end of each transfer (internal, not income), and conversion losses.
 * Returns how many rows changed.
 */
export async function classifyPending(now: Date = new Date()): Promise<number> {
  const [rules, shareOf] = await Promise.all([loadRules(), loadShares()])
  let changed = 0

  // 1. Rows on their own. Paged by id: rows no rule matches stay open, and a
  // fixed window over them would starve every newer row once they pile up.
  const singles: Update[] = []
  for (let lastId = '0'; ;) {
    const pending = await query<TxRow>(
      `SELECT ${COLS} FROM finance_transactions
        WHERE manual = false AND kind IS NULL AND source <> 'fx' AND id > $1::bigint ORDER BY id LIMIT ${MAX_ROWS}`, [lastId])
    for (const r of pending) {
      const c = classifyOne(asClassifiable(r), rules, shareOf)
      if (!c) continue
      // a transfer to the owner or partner waits for pairing as a reimbursement
      if (isTransferMark(c)) singles.push({ id: Number(r.id), kind: 'reimbursement', category: CAT.reimbursement, operationKey: null })
      else singles.push({ id: Number(r.id), kind: c.kind, category: c.category, operationKey: c.operationKey ?? null })
    }
    if (pending.length < MAX_ROWS) break
    lastId = String(pending[pending.length - 1].id)
  }
  await applyUpdates(singles)
  changed += singles.length

  // 2. Withdrawal pairing, over every open transfer leg (few rows; a backfill pairs too).
  const legsRows = await query<TxRow>(
    `SELECT ${COLS} FROM finance_transactions
      WHERE manual = false AND source <> 'fx' AND amount < 0 AND amount_usd IS NOT NULL AND kind IN ('withdrawal', 'reimbursement')`)
  const legs: TransferLeg[] = []
  const current = new Map<number, string | null>()
  for (const r of legsRows) {
    // a returned, cancelled or failed leg moved no money and pairs with nothing
    if (!countable({ source: r.source, status: r.status, rawCategory: r.raw_category, extId: r.ext_id })) continue
    const c = classifyOne(asClassifiable(r), rules, shareOf)
    if (!isTransferMark(c)) continue
    legs.push({ id: Number(r.id), occurredAt: r.occurred_at.toISOString(), amountUsd: Math.abs(Number(r.amount_usd)), operation: operationFromAccountKey(r.account_key), target: c.transfer })
    current.set(Number(r.id), r.kind)
  }
  const paired: Update[] = []
  for (const [id, kind] of pairWithdrawals(legs)) {
    if (current.get(id) === kind) continue
    paired.push({ id, kind, category: kind === 'withdrawal' ? CAT.withdrawal : CAT.reimbursement, operationKey: null })
  }
  await applyUpdates(paired)
  changed += paired.length

  // 3. The incoming end of a transfer between his accounts is not income.
  const since = new Date(now.getTime() - CROSS_DAYS * DAY_MS).toISOString()
  const { outs, ins, inRows } = await loadTransferEnds(rules, since, null)
  const matched = matchTransfers(outs, ins)
  const ends: Update[] = []
  for (const inId of matched.values()) {
    const r = inRows.get(inId)
    if (!r || r.manual || r.kind === 'internal') continue
    if (r.kind === null || r.kind === 'income') ends.push({ id: inId, kind: 'internal', category: CAT.transfer, operationKey: null })
  }
  await applyUpdates(ends)
  changed += ends.length

  // 4. Conversion losses.
  changed += await recordConversionLosses(since)
  return changed
}

/**
 * Outgoing transfers to the owner's Wise or Airwallex (by the destination
 * rule's operation_key) and the incoming rows that may be their other end.
 * fromOps restricts the sending operations (null = any).
 */
async function loadTransferEnds(rules: CategoryRule[], sinceIso: string, fromOps: string[] | null): Promise<{
  outs: OutgoingTransfer[]; ins: IncomingTransfer[]; inRows: Map<number, TxRow>; outRows: Map<number, TxRow>
}> {
  const [outRowsList, inRowsList] = await Promise.all([
    query<TxRow>(
      `SELECT ${COLS} FROM finance_transactions
        WHERE source <> 'fx' AND amount < 0 AND amount_usd IS NOT NULL
          AND kind IN ('internal', 'reimbursement', 'withdrawal') AND occurred_at >= $1`, [sinceIso]),
    // arrivals: anything positive into Wise or Airwallex except store money, client payments and bank mechanics
    query<TxRow>(
      `SELECT ${COLS} FROM finance_transactions
        WHERE source <> 'fx' AND amount > 0 AND amount_usd IS NOT NULL
          AND account_key ~ '^(wise|airwallex)\\.' AND occurred_at >= $1::timestamptz - interval '1 day'
          AND (kind IS NULL OR kind NOT IN ('payout', 'third_party_ads', 'fx'))
          AND COALESCE(raw_category, '') !~* '^(conversion|issuing)'`, [sinceIso]),
  ])
  const outs: OutgoingTransfer[] = []
  const outRows = new Map<number, TxRow>()
  for (const r of outRowsList) {
    const o = toOutgoing(r, rules, fromOps)
    if (o) { outs.push(o); outRows.set(o.id, r) }
  }
  const inRows = new Map<number, TxRow>()
  const ins: IncomingTransfer[] = inRowsList.map(r => {
    inRows.set(Number(r.id), r)
    return { id: Number(r.id), occurredAt: r.occurred_at.toISOString(), amountUsd: Number(r.amount_usd), operation: operationFromAccountKey(r.account_key) }
  })
  return { outs, ins, inRows, outRows }
}

const TRANSIT_TO = ['wise', 'airwallex']

function toOutgoing(r: TxRow, rules: CategoryRule[], fromOps: string[] | null): OutgoingTransfer | null {
  const from = operationFromAccountKey(r.account_key)
  if (!from || (fromOps && !fromOps.includes(from))) return null
  const acct = matchAccountRule(asClassifiable(r), rules)
  if (!acct || (acct.kind !== 'owner_account' && acct.kind !== 'own_account')) return null
  const to = acct.operationKey
  if (!to || !TRANSIT_TO.includes(to) || to === from) return null
  // Wise only feeds Airwallex; anything else leaving Wise is not his
  if (from === 'wise' && to !== 'airwallex') return null
  return {
    id: Number(r.id), source: r.source, extId: r.ext_id, occurredAt: r.occurred_at.toISOString(),
    amountUsd: Math.abs(Number(r.amount_usd)), fromOperation: from, toOperation: to,
    counterparty: r.counterparty, description: r.description,
  }
}

async function recordConversionLosses(sinceIso: string): Promise<number> {
  const rows = await query<TxRow>(
    `SELECT ${COLS} FROM finance_transactions
      WHERE source <> 'fx' AND occurred_at >= $1
        AND (raw_category ~* '^conversion' OR description ~* '^converted')`, [sinceIso])
  const groups = new Map<string, { source: string; key: string; legs: ConversionLeg[]; op: string | null }>()
  for (const r of rows) {
    const key = conversionKey(r.raw)
    if (!key) continue
    const g = groups.get(`${r.source}:${key}`) ?? { source: r.source, key, legs: [], op: r.operation_key }
    g.legs.push({ id: Number(r.id), amount: Number(r.amount), currency: r.currency, amountUsd: r.amount_usd === null ? null : Number(r.amount_usd), occurredAt: r.occurred_at.toISOString(), accountKey: r.account_key })
    groups.set(`${r.source}:${key}`, g)
  }
  let n = 0
  for (const g of groups.values()) {
    const loss = conversionLoss(g.legs)
    if (!loss || Math.abs(loss.loss) < 0.01) continue
    const amount = round2(-loss.loss)
    const res = await query<{ id: string }>(
      `INSERT INTO finance_transactions AS t (source, ext_id, account_key, occurred_at, amount, currency, amount_usd,
         counterparty, description, kind, category, operation_key)
       VALUES ('fx', $1, $2, $3, $4, 'USD', $4, 'Câmbio', $5, 'fx', $6, $7)
       ON CONFLICT (source, ext_id) DO UPDATE SET amount = EXCLUDED.amount, amount_usd = EXCLUDED.amount_usd, occurred_at = EXCLUDED.occurred_at
        WHERE t.manual = false AND t.amount IS DISTINCT FROM EXCLUDED.amount
       RETURNING id`,
      [`${g.source}:${g.key}`, loss.buy.accountKey, loss.buy.occurredAt, amount,
        `Conversão ${loss.sell.currency} → ${loss.buy.currency}`, CAT.fx, operationFromAccountKey(loss.buy.accountKey) ?? g.op])
    n += res.length
  }
  return n
}

// ─── Owner's hand ─────────────────────────────────────────────────────────────

/**
 * {transactionId, category, kind?, remember?}. The owner's choice is final
 * for this row (manual); with remember, every future row from the same name
 * follows it, and the past ones not set by hand are redone now.
 */
export async function categorizeTransaction(body: Record<string, unknown>): Promise<void> {
  const id = body.transactionId
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) throw new FinanceInputError('movimento inválido')
  const category = text(body.category, 'categoria', 80, true)
  let kind: TxKind | null = null
  if (body.kind !== undefined && body.kind !== null && body.kind !== '') {
    if (typeof body.kind !== 'string' || !(TX_KINDS as string[]).includes(body.kind)) throw new FinanceInputError('tipo inválido')
    kind = body.kind as TxKind
  }
  const rows = await query<{ amount: string; kind: string | null; counterparty: string; description: string }>(
    `SELECT amount::text, kind, counterparty, description FROM finance_transactions WHERE id = $1 AND source <> 'fx'`, [id])
  if (!rows.length) throw new FinanceInputError('movimento não encontrado')
  const row = rows[0]
  // Naming a category without a kind means "this is spending" (or "income"),
  // unless the row already had a spending kind (ads, supplier…) to keep.
  const keep = row.kind && !['internal', 'payout', 'withdrawal', 'reimbursement'].includes(row.kind) ? row.kind : null
  const finalKind = kind ?? keep ?? (Number(row.amount) < 0 ? 'expense' : 'income')

  // Checked before anything is written: the name may be (or contain, or sit
  // inside) one of his own accounts' markers. A remembered rule beats the
  // markers, so it would silently turn every transfer to it into spending and
  // stop money-in-transit and withdrawal pairing from seeing it.
  // Only a real counterparty is remembered: the description fallback ("Compra
  // no cartão") would match every card purchase.
  let match: string | null = null
  if (body.remember === true) {
    match = (row.counterparty ?? '').trim() ? counterpartyLabel(row.counterparty).toLowerCase() : ''
    if (match.length < 3 || match === '(sem nome)') throw new FinanceInputError('sem nome para lembrar')
    const clash = await query<{ kind: string }>(
      `SELECT kind FROM finance_category_rules
        WHERE kind = ANY($2::text[]) AND btrim(match) <> ''
          AND (position(lower(btrim(match)) in $1) > 0 OR position($1 in lower(btrim(match))) > 0)
        LIMIT 1`, [match, ACCOUNT_RULE_KINDS])
    if (clash.length) {
      throw new FinanceInputError('esse nome é de uma conta sua ou do sócio; não dá para lembrar como categoria')
    }
  }

  await query(`UPDATE finance_transactions SET category = $2, kind = $3, manual = true WHERE id = $1`, [id, category, finalKind])

  if (match) {
    await query(
      `INSERT INTO finance_category_rules (match, category, kind) VALUES ($1, $2, $3)
       ON CONFLICT (match) DO UPDATE SET category = EXCLUDED.category, kind = EXCLUDED.kind`, [match, category, finalKind])
    await query(
      `UPDATE finance_transactions SET kind = NULL, category = NULL
        WHERE manual = false AND source <> 'fx'
          AND (position($1 in lower(counterparty)) > 0 OR position($1 in lower(description)) > 0)`, [match])
    await classifyPending()
  }
}

// ─── Money in transit ─────────────────────────────────────────────────────────

/**
 * Transfers from the shared accounts (Relay, EPOCH's Revolut) to the owner's
 * Wise or Airwallex, and from Wise to Airwallex, that already left the source balance (settled; at Revolut, pending too)
 * in the last 10 days and have no matching arrival yet. ACH takes 1–3
 * business days; without this the total dips while the money is on the road.
 */
export async function inTransit(now: Date = new Date()): Promise<InTransit> {
  const rules = await loadRules()
  // Older transfers are loaded too, so their late arrivals are not credited to newer ones.
  const since = new Date(now.getTime() - (TRANSIT_LOOKBACK_DAYS + TRANSIT_ARRIVAL_DAYS) * DAY_MS).toISOString()
  const { outs, ins, outRows } = await loadTransferEnds(rules, since, ['relay', 'epoch', 'wise'])
  // Every countable out goes to the matcher (a still-pending one included), so
  // an arrival is taken by its own transfer first and not credited to a newer
  // one of a similar amount; only those that already left are shown.
  // (the partner's half of a withdrawal is already out: toOutgoing only takes legs to his own accounts)
  const all = outs.filter(o => {
    const r = outRows.get(o.id)!
    return countable({ source: r.source, status: r.status, rawCategory: r.raw_category, extId: r.ext_id })
  })
  const leftIds = new Set(all.filter(o => { const r = outRows.get(o.id)!; return leftSourceBalance(r.source, r.status) }).map(o => o.id))
  const items: InTransitItem[] = pendingTransfers(all, ins, now).filter(o => leftIds.has(o.id)).map(o => ({
    source: o.source, extId: o.extId, occurredAt: o.occurredAt, amountUsd: round2(o.amountUsd),
    fromOperation: o.fromOperation, toOperation: o.toOperation, counterparty: o.counterparty, description: o.description,
  }))
  return { total: round2(items.reduce((s, i) => s + i.amountUsd, 0)), items, at: now.toISOString() }
}

// ─── The month's expenses ─────────────────────────────────────────────────────

const SPENDING: string[] = ['expense', 'ads', 'supplier', 'fx']
const UNCATEGORIZED = 'Sem categoria'

/**
 * Month (America/Sao_Paulo) by kind and category. With mine, each row counts
 * at its operation's share (a 50% account's $100 is $50 of his).
 *
 * Not expenses: transfers between his accounts, store payouts, withdrawals
 * (listed apart). A reimbursement to the owner is not an expense either — the
 * expense is the original payment, already counted where it was paid — but in
 * mine the partner's part of it comes back as a negative line; a
 * reimbursement to the partner is the partner's out-of-pocket expense and counts.
 */
export async function monthlyExpenses(month: string, opts: { mine?: boolean } = {}): Promise<ExpensesReport> {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FinanceInputError('mês inválido')
  const mine = opts.mine === true
  const [rules, rows] = await Promise.all([
    loadRules(),
    query<TxRow & { share: string | null }>(
      `SELECT ${COLS.split(',').map(c => `t.${c.trim()}`).join(', ')}, o.share::text AS share
         FROM finance_transactions t LEFT JOIN finance_operations o ON o.key = t.operation_key
        WHERE t.occurred_at >= (($1::text || '-01')::date)::timestamp AT TIME ZONE $2
          AND t.occurred_at <  ((($1::text || '-01')::date + interval '1 month'))::timestamp AT TIME ZONE $2
        ORDER BY t.occurred_at DESC`, [month, FINANCE_TZ]),
  ])

  const groups = new Map<string, { kind: string; category: string; total: number; count: number; items: Map<string, { total: number; count: number }> }>()
  const add = (kind: string, category: string, name: string, value: number) => {
    const k = `${kind}\u0000${category}`
    const g = groups.get(k) ?? { kind, category, total: 0, count: 0, items: new Map() }
    g.total += value; g.count++
    const it = g.items.get(name) ?? { total: 0, count: 0 }
    it.total += value; it.count++
    g.items.set(name, it)
    groups.set(k, g)
  }
  const income = new Map<string, number>()
  const addIncome = (category: string, value: number) => income.set(category, (income.get(category) ?? 0) + value)
  const uncategorized: ExpensesReport['uncategorized'] = []
  const withdrawals: ExpensesReport['withdrawals'] = { total: 0, items: [] }
  const reimbursements = { total: 0, count: 0 }
  const tpa = { spent: 0, received: 0 }
  let missingRate = 0

  for (const r of rows) {
    if (!countable({ source: r.source, status: r.status, rawCategory: r.raw_category, extId: r.ext_id })) continue
    if (r.amount_usd === null) { missingRate++; continue }
    const usd = Number(r.amount_usd)
    const share = r.operation_key === null || r.share === null ? 1 : Number(r.share)
    const f = mine ? share : 1
    const name = counterpartyLabel(r.counterparty, r.description)
    const kind = r.kind

    if (kind === null) {
      if (uncategorized.length < 200) uncategorized.push({
        id: Number(r.id), occurredAt: r.occurred_at.toISOString(), amountUsd: usd, counterparty: r.counterparty,
        description: r.description, source: r.source, operation: r.operation_key,
      })
      if (usd < 0) add('expense', UNCATEGORIZED, name, -usd * f)
      else addIncome(UNCATEGORIZED, usd * f)
      continue
    }
    if (kind === 'internal' || kind === 'payout') continue
    if (kind === 'withdrawal') {
      const to = matchAccountRule(asClassifiable(r), rules)
      withdrawals.total += Math.abs(usd)
      withdrawals.items.push({
        occurredAt: r.occurred_at.toISOString(), amountUsd: round2(Math.abs(usd)), counterparty: name, operation: r.operation_key,
        to: to?.kind === 'owner_account' ? 'owner' : to?.kind === 'partner_account' ? 'partner' : null,
      })
      continue
    }
    if (kind === 'reimbursement') {
      if (usd >= 0) continue
      reimbursements.total += -usd; reimbursements.count++
      const toPartner = matchAccountRule(asClassifiable(r), rules)?.kind === 'partner_account'
      if (toPartner) add('reimbursement', 'Reembolso ao sócio', name, -usd * f)
      else if (mine && share < 1) add('reimbursement', 'Parte do sócio nos reembolsos', name, usd * (1 - share))
      continue
    }
    if (kind === 'third_party_ads') {
      if (usd < 0) { add(kind, r.category ?? CAT.thirdPartyAds, name, -usd * f); tpa.spent += -usd * f }
      else { addIncome(CAT.thirdPartyAds, usd * f); tpa.received += usd * f }
      continue
    }
    if (kind === 'income') { addIncome(r.category ?? 'Outras entradas', usd * f); continue }
    if (SPENDING.includes(kind)) { add(kind, r.category ?? UNCATEGORIZED, name, -usd * f); continue }
    // an unknown kind (typed by hand in the database) still shows, never vanishes
    add(kind, r.category ?? UNCATEGORIZED, name, -usd * f)
  }

  const outGroups: ExpenseGroup[] = [...groups.values()].map(g => ({
    kind: g.kind, category: g.category, group: categoryGroup(g.category), total: round2(g.total), count: g.count,
    items: [...g.items].map(([counterparty, v]) => ({ counterparty, total: round2(v.total), count: v.count }))
      .sort((a, b) => b.total - a.total).slice(0, 10),
  })).sort((a, b) => b.total - a.total)

  return {
    month, mine,
    total: round2(outGroups.reduce((s, g) => s + g.total, 0)),
    groups: outGroups,
    uncategorized,
    income: [...income].map(([category, total]) => ({ category, total: round2(total) })).sort((a, b) => b.total - a.total),
    thirdPartyAds: { spent: round2(tpa.spent), received: round2(tpa.received), net: round2(tpa.received - tpa.spent) },
    withdrawals: { total: round2(withdrawals.total), items: withdrawals.items },
    reimbursements: { total: round2(reimbursements.total), count: reimbursements.count },
    missingRate,
  }
}
