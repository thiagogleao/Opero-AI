import { query } from '../db'
import { shiftDate, type DateRange } from '../engine/dates'
import { computePnL } from '../engine/pnl'
import { formatMoney, formatSignedMoney, plural } from '../format'
import { toProfitSummary, type ProfitSummary } from '../profitCalc'
import { countable } from './categories'
import { FINANCE_TZ, FinanceInputError, loadHistory, round2, type FinanceSnapshot } from './core'
import { supplierBilled } from './supplier'

/**
 * The bridge from the profit Opero shows to the real growth of the owner's
 * money, per operation:
 *
 *   Opero profit (× share)
 *   + steps: what Opero does not see (each already × share, negative = less money)
 *   + unexplained
 *   = real change of operation.mine between two daily closes
 *
 * The steps:
 *   supplier       the supplier's bill for new orders minus Opero's cost of
 *                  goods for the same store and days. The supplier price
 *                  includes boxes, bags, cards and shipping, so it is compared
 *                  against everything Opero prices as product + shipping.
 *   refunds        refunds and chargebacks: the engine keeps them out of the
 *                  headline profit (it shows them apart, as cash result).
 *   expenses       card and bank spending outside the stores (personal, AI
 *                  tools, FX losses, reimbursements), by category. Meta,
 *                  supplier payments and payouts stay out: Opero already
 *                  counts ads and product cost, and a payout is revenue
 *                  arriving, not new money.
 *   income         money that came in from outside the stores.
 *   third parties  ads run for other companies, net of what they paid back.
 *   withdrawals    informational (0): the money changed pocket, it did not
 *                  vanish — the partner's half leaves, the owner's half lands
 *                  in another of his operations.
 *
 * The real change is measured between closes, so the window is aligned to
 * them: from the day after the last close before `from` to the last close on
 * or before `to`. Profit and steps use that same window, or the bridge would
 * compare different days.
 */

export interface BridgeStep { label: string; amount: number; detail?: string }
export interface BridgeOperation {
  key: string
  name: string
  share: number
  operoProfit: number | null
  realChange: number | null
  steps: BridgeStep[]
  unexplained: number | null
  /** Caveats the screen should show next to the numbers. */
  notes?: string[]
}
export interface ProfitBridge {
  /** The window actually compared (aligned to the daily closes; see above). */
  from: string
  to: string
  /** First day whose close has a value per operation; earlier closes cannot start a bridge. */
  firstSnapshot: string | null
  operations: BridgeOperation[]
  total: BridgeOperation
  /** What was asked, when the closes moved the window. */
  requested?: DateRange
  /** The two closes compared (null when missing). */
  startSnapshot?: string | null
  endSnapshot?: string | null
}

// ─── Inputs of the pure arithmetic ────────────────────────────────────────────

export type BridgeSummary = Pick<ProfitSummary, 'configured' | 'netProfit' | 'totalCogs' | 'totalShipping' | 'totalAdditionalUnitSavings'>

export interface BridgeTenantInput {
  tenantId: string
  name: string
  summary: BridgeSummary
  /** Refunds + chargebacks + chargeback fees the engine keeps out of netProfit. */
  adjustments: number
  /** null when the store has no supplier line; error when the bills could not be read. */
  supplier: { newOrders: number; invoices: number; missingNewOrders: number } | null | 'error'
}

/** Movements of one operation, grouped by kind and category. Outflows are negative. */
export interface BridgeTxGroup {
  kind: string | null
  category: string | null
  inflow: number
  outflow: number
  count: number
  /** Movements with no dollar value (foreign currency not converted): left out. */
  missingUsd: number
}

export interface BridgeOperationInput {
  key: string
  name: string
  share: number
  tenants: BridgeTenantInput[]
  /** operation.mine at the start and end closes; null when not in that close. */
  startMine: number | null
  endMine: number | null
  transactions: BridgeTxGroup[]
}

export interface BridgeInputs {
  from: string
  to: string
  requested?: DateRange
  firstSnapshot: string | null
  startSnapshot: string | null
  endSnapshot: string | null
  operations: BridgeOperationInput[]
  /** Caveats about the whole bridge (movements with no operation, a store in two operations…). */
  notes?: string[]
}

// ─── Pure arithmetic ──────────────────────────────────────────────────────────

/** Kinds that are spending (or its refund) Opero never sees. */
const EXPENSE_KINDS = ['expense', 'fx', 'reimbursement']
/** Kinds Opero already counts (ads, product cost) or that are revenue arriving (payout). */
const NOT_BRIDGED = ['ads', 'supplier', 'payout']
/** Label when a movement of these kinds has no category. */
const KIND_LABEL: Record<string, string> = {
  expense: 'Gastos sem categoria',
  fx: 'Câmbio e taxas',
  reimbursement: 'Reembolsos de despesa',
  income: 'Entradas sem categoria',
}

export const SUPPLIER_LABEL = 'Fornecedor cobrou além do custo do Opero'
export const REFUNDS_LABEL = 'Reembolsos e chargebacks'
export const THIRD_PARTY_LABEL = 'Anúncios para terceiros (líquido)'
export const WITHDRAWALS_LABEL = 'Retiradas de sócio'
export const INTERNAL_LABEL = 'Transferências entre suas contas'
export const UNCLASSIFIED_LABEL = 'Movimentos ainda sem classificação'

const fmt = (v: number) => formatMoney(v, { cents: 'always' })
const fmtSigned = (v: number) => formatSignedMoney(v, { cents: 'always' })
const nonZero = (v: number) => Math.abs(v) >= 0.005

/** What the supplier's price corresponds to in Opero: product + packaging + supplier fees − extra-unit discount + shipping. */
export function operoSupplierCost(s: BridgeSummary): number {
  return round2(s.totalCogs - s.totalAdditionalUnitSavings + s.totalShipping)
}

function supplierStep(op: BridgeOperationInput, notes: string[]): BridgeStep | null {
  const parts: string[] = []
  const flags: string[] = []
  let diff = 0
  let shipping = 0
  let used = 0
  for (const t of op.tenants) {
    if (t.supplier === null) continue
    if (t.supplier === 'error') { notes.push(`${t.name}: cobranças do fornecedor não lidas agora`); continue }
    if (t.supplier.invoices === 0) { notes.push(`${t.name}: nenhuma cobrança do fornecedor no período`); continue }
    if (t.supplier.missingNewOrders > 0) {
      // A statement without "new orders" leaves the billed total short; comparing it
      // with Opero's cost would invent a difference, so this store stays out.
      notes.push(`${t.name}: ${plural(t.supplier.missingNewOrders, 'cobrança', 'cobranças')} do fornecedor sem "pedidos novos" no período; fica fora da ponte`)
      continue
    }
    const cost = operoSupplierCost(t.summary)
    diff += t.supplier.newOrders - cost
    shipping += t.summary.totalShipping
    used++
    parts.push(`${t.name}: cobrou ${fmt(t.supplier.newOrders)}, Opero ${fmt(cost)}`)
  }
  if (!used) return null
  const what = shipping > 0
    ? 'custo do Opero = produto + embalagem + taxas − desconto por unidade extra + frete (o preço do fornecedor já inclui o frete)'
    : 'custo do Opero = produto + embalagem + taxas − desconto por unidade extra (o frete está dentro do preço do fornecedor e do custo do produto)'
  return { label: SUPPLIER_LABEL, amount: round2(-diff * op.share), detail: [...parts, what, ...flags].join(' · ') }
}

function movementSteps(op: BridgeOperationInput): BridgeStep[] {
  const groups = new Map<string, { amount: number; count: number; missing: number }>()
  const add = (label: string, g: BridgeTxGroup) => {
    const e = groups.get(label) ?? { amount: 0, count: 0, missing: 0 }
    e.amount += g.inflow + g.outflow
    e.count += g.count
    e.missing += g.missingUsd
    groups.set(label, e)
  }
  let third: { inflow: number; outflow: number; count: number } | null = null
  let withdrawal: { inflow: number; outflow: number; count: number } | null = null
  let internal: { inflow: number; outflow: number; count: number } | null = null
  let unclassified: { inflow: number; outflow: number; count: number } | null = null
  const sum = (acc: typeof third, g: BridgeTxGroup) => ({
    inflow: (acc?.inflow ?? 0) + g.inflow, outflow: (acc?.outflow ?? 0) + g.outflow, count: (acc?.count ?? 0) + g.count,
  })

  for (const g of op.transactions) {
    if (g.kind && EXPENSE_KINDS.includes(g.kind)) add(g.category || KIND_LABEL[g.kind], g)
    else if (g.kind === 'income') add(g.category ? `Entrada: ${g.category}` : KIND_LABEL.income, g)
    else if (g.kind === 'third_party_ads') third = sum(third, g)
    else if (g.kind === 'withdrawal') withdrawal = sum(withdrawal, g)
    else if (g.kind === 'internal') internal = sum(internal, g)
    else if (!g.kind) unclassified = sum(unclassified, g)
    // ads, supplier, payout: Opero already counts them (or they are revenue arriving)
    else if (!NOT_BRIDGED.includes(g.kind)) add(g.category || g.kind, g) // a kind typed by hand still shows, never vanishes
  }

  const steps: BridgeStep[] = [...groups]
    // a group that nets to zero says nothing, unless part of it was left out
    .filter(([, g]) => nonZero(g.amount * op.share) || g.missing > 0)
    .map(([label, g]) => ({
      label,
      amount: round2(g.amount * op.share),
      detail: `${plural(g.count, 'movimento', 'movimentos')}`
        + (g.missing ? ` · ${g.missing} sem valor em dólar ficaram fora` : ''),
    }))
    .sort((a, b) => a.amount - b.amount)

  if (third) {
    steps.push({
      label: THIRD_PARTY_LABEL, amount: round2((third.inflow + third.outflow) * op.share),
      detail: `gasto ${fmt(-third.outflow * op.share)} · recebido ${fmt(third.inflow * op.share)}`,
    })
  }
  if (withdrawal) {
    const out = -withdrawal.outflow * op.share
    const inn = withdrawal.inflow * op.share
    const moved = [nonZero(out) ? `saíram ${fmt(out)}` : '', nonZero(inn) ? `entraram ${fmt(inn)}` : ''].filter(Boolean).join(' · ')
    steps.push({
      label: WITHDRAWALS_LABEL, amount: 0,
      detail: `${moved ? `${moved} (sua parte) · ` : ''}o dinheiro mudou de bolso, não é lucro nem prejuízo`,
    })
  }
  if (internal) {
    steps.push({
      label: INTERNAL_LABEL, amount: 0,
      detail: `líquido ${fmtSigned((internal.inflow + internal.outflow) * op.share)} nesta operação (sua parte) · no total se anulam; o que está a caminho aparece como "em trânsito"`,
    })
  }
  if (unclassified) {
    steps.push({
      label: UNCLASSIFIED_LABEL, amount: 0,
      detail: `${plural(unclassified.count, 'movimento', 'movimentos')}, líquido ${fmtSigned((unclassified.inflow + unclassified.outflow) * op.share)} (sua parte) · classifique em Gastos para entrarem na ponte`,
    })
  }
  return steps
}

export function assembleOperation(op: BridgeOperationInput): BridgeOperation {
  const notes: string[] = []
  const hasStores = op.tenants.length > 0
  const operoProfit = hasStores ? round2(op.tenants.reduce((s, t) => s + t.summary.netProfit, 0) * op.share) : null
  for (const t of op.tenants) {
    if (!t.summary.configured) notes.push(`${t.name}: custos não configurados no Opero, o lucro dela não desconta produto`)
  }
  const realChange = op.startMine !== null && op.endMine !== null ? round2(op.endMine - op.startMine) : null

  const steps: BridgeStep[] = []
  const supplier = supplierStep(op, notes)
  if (supplier) steps.push(supplier)
  const adjustments = op.tenants.reduce((s, t) => s + t.adjustments, 0)
  if (nonZero(adjustments)) {
    steps.push({ label: REFUNDS_LABEL, amount: round2(-adjustments * op.share), detail: 'o Opero mostra à parte, fora do lucro' })
  }
  steps.push(...movementSteps(op))

  const explained = round2(steps.reduce((s, x) => s + x.amount, 0))
  const unexplained = realChange !== null && operoProfit !== null ? round2(realChange - (operoProfit + explained)) : null
  return { key: op.key, name: op.name, share: op.share, operoProfit, realChange, steps, unexplained, ...(notes.length ? { notes } : {}) }
}

/** The sum across operations, steps merged by label. */
export function sumOperations(ops: BridgeOperation[], extraNotes: string[] = []): BridgeOperation {
  const profits = ops.map(o => o.operoProfit).filter((v): v is number => v !== null)
  const operoProfit = profits.length ? round2(profits.reduce((s, v) => s + v, 0)) : null
  // One operation missing from a close leaves the total unknown, not smaller.
  const realChange = ops.length && ops.every(o => o.realChange !== null)
    ? round2(ops.reduce((s, o) => s + (o.realChange as number), 0)) : null

  const merged = new Map<string, { amount: number; parts: { op: string; step: BridgeStep }[] }>()
  for (const o of ops) {
    for (const s of o.steps) {
      const e = merged.get(s.label) ?? { amount: 0, parts: [] }
      e.amount += s.amount
      e.parts.push({ op: o.name, step: s })
      merged.set(s.label, e)
    }
  }
  const steps: BridgeStep[] = [...merged].map(([label, e]) => {
    const detail = e.parts.length === 1
      ? e.parts[0].step.detail
      : e.parts.map(p => (nonZero(p.step.amount) ? `${p.op} ${fmtSigned(p.step.amount)}` : `${p.op}: ${p.step.detail ?? ''}`)).join(' · ')
    return { label, amount: round2(e.amount), ...(detail ? { detail } : {}) }
  })

  const explained = round2(steps.reduce((s, x) => s + x.amount, 0))
  const unexplained = realChange !== null && operoProfit !== null ? round2(realChange - (operoProfit + explained)) : null
  const missing = ops.filter(o => o.realChange === null).map(o => o.name)
  const notes = [
    ...(missing.length && missing.length < ops.length ? [`sem valor no fechamento: ${missing.join(', ')}`] : []),
    ...extraNotes,
    ...ops.flatMap(o => (o.notes ?? []).map(n => `${o.name} · ${n}`)),
  ]
  return { key: 'total', name: 'Total', share: 1, operoProfit, realChange, steps, unexplained, ...(notes.length ? { notes } : {}) }
}

export function assembleBridge(inputs: BridgeInputs): ProfitBridge {
  const operations = inputs.operations.map(assembleOperation)
  return {
    from: inputs.from,
    to: inputs.to,
    firstSnapshot: inputs.firstSnapshot,
    operations,
    total: sumOperations(operations, inputs.notes),
    ...(inputs.requested ? { requested: inputs.requested } : {}),
    startSnapshot: inputs.startSnapshot,
    endSnapshot: inputs.endSnapshot,
  }
}

type SnapshotPoint = Pick<FinanceSnapshot, 'date' | 'operations'>

/**
 * The two closes a bridge compares and the window they cover. The start is
 * the last close before `from` (the money as the period began); the end is
 * the last close on or before `to`. Without a per-operation start (points
 * imported from the old app have none) there is no real change, and the
 * requested window stands.
 */
export function pickSnapshots(history: SnapshotPoint[], from: string, to: string): {
  start: SnapshotPoint | null; end: SnapshotPoint | null; firstSnapshot: string | null; window: DateRange; comparable: boolean
} {
  const sorted = [...history].sort((a, b) => a.date.localeCompare(b.date))
  const start = sorted.filter(s => s.date < from).at(-1) ?? null
  const end = sorted.filter(s => s.date <= to).at(-1) ?? null
  const firstSnapshot = sorted.find(s => s.operations && s.operations.length)?.date ?? null
  const comparable = !!(start?.operations?.length && end?.operations?.length && end.date >= from)
  const window = comparable ? { from: shiftDate(start!.date, 1), to: end!.date } : { from, to }
  return { start, end, firstSnapshot, window, comparable }
}

export function mineAt(point: SnapshotPoint | null, key: string): number | null {
  const op = point?.operations?.find(o => o.key === key)
  return op ? Number(op.mine) : null
}

// ─── Loader ───────────────────────────────────────────────────────────────────

/** The instant a calendar day starts in `tz`, as ISO (no fixed offset assumed). */
export function dayStartIso(date: string, tz: string = FINANCE_TZ): string {
  const guess = Date.parse(`${date}T00:00:00Z`)
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(t)).map(x => [x.type, x.value]))
    const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second))
    return local - Math.floor(t / 1000) * 1000
  }
  let t = guess - offsetAt(guess)
  const again = offsetAt(t)
  if (guess - again !== t) t = guess - again // the offset changed in between (DST)
  return new Date(t).toISOString()
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

export async function profitBridge(from: string, to: string): Promise<ProfitBridge> {
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || from > to) {
    throw new FinanceInputError('período inválido')
  }

  const [structure, history] = await Promise.all([
    query<{ key: string; name: string; share: number; tenant_id: string | null; kind: string | null }>(
      `SELECT o.key, o.name, o.share, l.tenant_id, l.kind
         FROM finance_operations o
         LEFT JOIN finance_lines l ON l.operation_id = o.id AND l.archived_at IS NULL
        WHERE o.archived_at IS NULL
        ORDER BY o.position, o.id, l.position, l.id`),
    loadHistory(),
  ])
  const { start, end, firstSnapshot, window, comparable } = pickSnapshots(history, from, to)

  const ops: { key: string; name: string; share: number; tenants: string[]; supplierTenants: Set<string> }[] = []
  for (const r of structure) {
    let op = ops.find(o => o.key === r.key)
    if (!op) { op = { key: r.key, name: r.name, share: Number(r.share), tenants: [], supplierTenants: new Set() }; ops.push(op) }
    if (r.tenant_id && !op.tenants.includes(r.tenant_id)) op.tenants.push(r.tenant_id)
    if (r.tenant_id && r.kind === 'supplier') op.supplierTenants.add(r.tenant_id)
  }
  const notes: string[] = []
  const allTenants = [...new Set(ops.flatMap(o => o.tenants))]
  const shared = allTenants.filter(t => ops.filter(o => o.tenants.includes(t)).length > 1)

  // One engine pass for every store: the same function getProfitSummary uses
  // (toProfitSummary over computeStorePnL), so netProfit is the Opero headline
  // to the cent, and the refunds/chargebacks it keeps apart come with it.
  const pnl = await computePnL(allTenants, window)
  if (shared.length) {
    notes.push(`${shared.map(t => pnl.get(t)?.store.name ?? t).join(', ')} em mais de uma operação: o lucro conta em cada uma`)
  }

  const fromIso = dayStartIso(window.from)
  const toIso = dayStartIso(shiftDate(window.to, 1))
  const supplierTenants = [...new Set(ops.flatMap(o => [...o.supplierTenants]))]
  const billed = new Map<string, BridgeTenantInput['supplier']>()
  await Promise.all(supplierTenants.map(async t => {
    try {
      billed.set(t, await supplierBilled(t, fromIso, toIso))
    } catch (err) {
      console.error('[finance] cobranças do fornecedor não lidas:', err instanceof Error ? err.message : err)
      billed.set(t, 'error')
    }
  }))

  // Grouped also by source/status/raw category so countable() — the rule the
  // expenses report uses (declined/reversed rows, card authorizations that the
  // clearing row repeats) — decides what moved money, not a second copy here.
  const rawTx = await query<{
    operation_key: string | null; kind: string | null; category: string | null
    source: string; status: string | null; raw_category: string | null; hold_id: string | null
    inflow: string; outflow: string; count: number; missing: number
  }>(
    `WITH t AS (
       SELECT operation_key, kind, category, source, status, raw_category,
              -- Relay card holds stored before the push dropped them: countable() needs the id prefix
              CASE WHEN source = 'relay' AND ext_id ~* '^authori[sz]ation#' THEN 'authorization#' END AS hold_id,
              COALESCE(amount_usd, CASE WHEN upper(currency) = 'USD' THEN amount END) AS usd
         FROM finance_transactions
        WHERE (occurred_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
          AND (kind IS NULL OR kind NOT IN ('ads', 'supplier', 'payout')))
     SELECT operation_key, kind, category, source, status, raw_category, hold_id,
            COALESCE(SUM(usd) FILTER (WHERE usd > 0), 0)::text AS inflow,
            COALESCE(SUM(usd) FILTER (WHERE usd < 0), 0)::text AS outflow,
            COUNT(*)::int AS count,
            COUNT(*) FILTER (WHERE usd IS NULL)::int AS missing
       FROM t GROUP BY operation_key, kind, category, source, status, raw_category, hold_id`,
    [window.from, window.to, FINANCE_TZ])
  const txMap = new Map<string, { operation_key: string | null; kind: string | null; category: string | null; inflow: number; outflow: number; count: number; missing: number }>()
  for (const r of rawTx) {
    if (!countable({ source: r.source, status: r.status, rawCategory: r.raw_category, extId: r.hold_id })) continue
    const k = JSON.stringify([r.operation_key, r.kind, r.category])
    const e = txMap.get(k) ?? { operation_key: r.operation_key, kind: r.kind, category: r.category, inflow: 0, outflow: 0, count: 0, missing: 0 }
    e.inflow += Number(r.inflow)
    e.outflow += Number(r.outflow)
    e.count += r.count
    e.missing += r.missing
    txMap.set(k, e)
  }
  const txRows = [...txMap.values()]
  const opKeys = new Set(ops.map(o => o.key))
  const orphan = txRows.filter(r => !r.operation_key || !opKeys.has(r.operation_key))
  if (orphan.length) {
    const n = orphan.reduce((s, r) => s + r.count, 0)
    const net = orphan.reduce((s, r) => s + Number(r.inflow) + Number(r.outflow), 0)
    notes.push(`${plural(n, 'movimento', 'movimentos')} sem operação (líquido ${fmtSigned(net)}) ficaram fora`)
  }

  const inputs: BridgeOperationInput[] = ops.map(op => ({
    key: op.key,
    name: op.name,
    share: op.share,
    tenants: op.tenants.map(t => {
      const p = pnl.get(t)
      const summary = p ? toProfitSummary(p.totals, p.configured) : null
      return {
        tenantId: t,
        name: p?.store.name ?? t,
        summary: summary ?? { configured: false, netProfit: 0, totalCogs: 0, totalShipping: 0, totalAdditionalUnitSavings: 0 },
        adjustments: p?.totals.adjustments ?? 0,
        supplier: op.supplierTenants.has(t) ? billed.get(t) ?? 'error' : null,
      }
    }),
    startMine: comparable ? mineAt(start, op.key) : null,
    endMine: comparable ? mineAt(end, op.key) : null,
    transactions: txRows.filter(r => r.operation_key === op.key).map(r => ({
      kind: r.kind, category: r.category, inflow: r.inflow, outflow: r.outflow, count: r.count, missingUsd: r.missing,
    })),
  }))

  if (!comparable) {
    notes.push(firstSnapshot
      ? `o crescimento real só existe a partir de ${firstSnapshot} (primeiro fechamento com valor por operação)`
      : 'ainda não há fechamento com valor por operação')
  }

  const moved = window.from !== from || window.to !== to
  return assembleBridge({
    from: window.from, to: window.to,
    ...(moved ? { requested: { from, to } } : {}),
    firstSnapshot,
    startSnapshot: start?.date ?? null,
    endSnapshot: end?.date ?? null,
    operations: inputs,
    notes,
  })
}
