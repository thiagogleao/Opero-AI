import { countable, META_RE } from './categories'

/**
 * "Cobranças da conta": the bank charges that come off an Opero account's
 * result and that the profit engine never sees (a Shopify plan, an AI tool,
 * an affiliate commission paid from the bank).
 *
 * An Opero account is a login (tenants.user_id). Each bank account_key belongs
 * to one Opero account (account_bank_keys), and the owner's exceptions are
 * rules (account_charge_rules), most specific first. Everything is data; this
 * file is pure (no database), so every rule is testable. The rows and rules
 * are loaded by accountChargesData.ts; the account result is assembled by
 * lib/views/accountCash.ts.
 *
 * Each row in the window that took money out is decided by the first step that
 * applies:
 *
 *   1. not countable() (declined, reverted, returned, a hold)   dropped
 *   2. a debit that came back (a "returned" credit pairs it)    out  'devolvido'
 *   3. Meta (Facebook): Opero already counts it                 out  'meta'  (never overridable)
 *      Shopify Payments pulling a negative balance (a non-card
 *      Shopify debit: refunds, chargebacks and their fees, which
 *      the engine already takes off as adjustments)            out  'shopify_payments'  (never overridable)
 *   4. the most specific rule: exclude → out 'regra'; include → in, for the rule's account
 *   5. a Relay card row whose card is not known (or not read
 *      while a card rule could apply)                           check (not in the total)
 *   6. the bank account's owner; none → dropped. Kinds that are
 *      not spending (supplier, internal…) → out with the kind;
 *      the rest (expense, fx, no kind, non-Meta ads) → in
 *   7. an "in" row with no dollar value                         check, never counted as 0
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/** One finance_transactions row, as the account charges need it. */
export interface ChargeRow {
  source: string
  extId: string
  accountKey: string
  /** Day in FINANCE_TZ (YYYY-MM-DD). */
  day: string
  /** Signed: money out is negative. null when the currency was not converted. */
  amountUsd: number | null
  /** Signed amount in the row's own currency: tells the direction when amountUsd is null. */
  amount?: number | null
  counterparty: string
  description: string
  status: string | null
  rawCategory: string | null
  kind: string | null
  category: string | null
  /** Relay card that paid it (raw->>'cardId'). */
  cardId: string | null
  /** Relay 'card' | 'ach' | 'transfer'…, Revolut 'card_payment'… (raw->>'type'). */
  type: string | null
}

/** One account_charge_rules row. Every non-null filter must hold. */
export interface ChargeRule {
  id: number
  key: string
  action: 'include' | 'exclude'
  /** Include target; null = the bank account's owner. */
  userId: string | null
  extId: string | null
  accountKey: string | null
  cardId: string | null
  /** Lowercase substring of counterparty + ' ' + description. */
  match: string | null
  /** Compared to |amountUsd|. */
  amountUsd: number | null
  /** Day in FINANCE_TZ. */
  occurredOn: string | null
  category: string | null
  note: string
}

export interface FinanceCard {
  cardId: string
  accountKey: string
  last4: string
  nickname: string
}

/** account_key → Opero account (user_id). */
export type BankKeys = Record<string, string>

export type Verdict = 'in' | 'out' | 'check'

export type DecisionReason =
  | 'regra' | 'padrão'                                   // in
  | 'devolvido' | 'meta' | 'shopify_payments'           // out (and 'regra')
  | 'supplier' | 'payout' | 'internal' | 'withdrawal' | 'reimbursement' | 'third_party_ads' | 'income'
  | 'cartão desconhecido' | 'cartão não lido' | 'sem valor em US$' // check

export interface Decision {
  row: ChargeRow
  verdict: Verdict
  /** The account the row counts for (in), or would count for (out, check). null = nobody. */
  userId: string | null
  reason: DecisionReason
  ruleId: number | null
  ruleKey: string | null
  category: string
  cardLast4: string | null
}

export interface ChargeItem {
  source: string
  extId: string
  date: string
  counterparty: string
  category: string
  accountKey: string
  bankLabel: string
  cardLast4: string | null
  /** Positive: what left the bank. null only on checks without a dollar value. */
  amount: number | null
  by: 'regra' | 'padrão'
  ruleKey: string | null
}

export interface CheckItem extends Omit<ChargeItem, 'by'> {
  reason: string
}

export interface OutGroup {
  reason: DecisionReason
  label: string
  count: number
  total: number
}

export interface AccountCharges {
  userId: string
  /** Σ of the 'in' rows (positive). */
  total: number
  count: number
  items: ChargeItem[]
  checks: { count: number; total: number; rows: CheckItem[] }
  out: OutGroup[]
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** A returned credit cancels a debit up to this many days before it. */
export const RETURN_PAIR_DAYS = 10

/** Kinds that are not spending of the account: the row stays off the list. */
export const OUT_KINDS = ['supplier', 'payout', 'internal', 'withdrawal', 'reimbursement', 'third_party_ads', 'income'] as const

/** Weights of a rule's filters: the most specific rule wins. */
const WEIGHT = { extId: 1000, cardId: 100, amountUsd: 10, occurredOn: 10, accountKey: 2, match: 1 } as const

export const OUT_LABEL: Record<string, string> = {
  meta: 'Meta (já contado no Opero)',
  supplier: 'Fornecedor (já no custo do produto)',
  internal: 'Transferências entre contas',
  withdrawal: 'Retiradas de sócio',
  reimbursement: 'Reembolsos de despesa',
  third_party_ads: 'Anúncios para terceiros',
  payout: 'Repasses',
  income: 'Entradas',
  shopify_payments: 'Shopify Payments (reembolsos e chargebacks já descontados)',
  devolvido: 'Devolvidos pelo banco',
  regra: 'Fora por regra do dono',
}

const CHECK_LABEL: Record<string, string> = {
  'cartão desconhecido': 'cartão que o Opero não conhece',
  'cartão não lido': 'cartão não lido do banco; uma regra de cartão pode valer',
  'sem valor em US$': 'sem valor em US$',
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const cents = (n: number) => Math.round(n * 100)
const fromCents = (c: number) => c / 100
const sameMoney = (a: number, b: number) => Math.abs(cents(a) - cents(b)) === 0

export const rowKey = (r: Pick<ChargeRow, 'source' | 'extId'>) => `${r.source}:${r.extId}`

const haystack = (r: Pick<ChargeRow, 'counterparty' | 'description'>) => `${r.counterparty ?? ''} ${r.description ?? ''}`.toLowerCase()

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`)

/** Money out: by the dollar value, else by the row's own amount (unknown counts as out). */
function isDebit(r: ChargeRow): boolean {
  if (r.amountUsd !== null && r.amountUsd !== undefined) return r.amountUsd < 0
  return r.amount === null || r.amount === undefined || r.amount < 0
}

/**
 * Shopify Payments pays out by ACH (Relay) or transfer/topup (Revolut); the
 * only debits it makes on those rails cover a negative payout balance:
 * refunds, chargebacks and the dispute fee, all already in the engine's
 * adjustments. Shopify bills (plan, apps, Shop Campaign) come on a card.
 */
const SHOPIFY_PAYOUT_TYPES = ['ach', 'transfer', 'topup']
export const isShopifyPaymentsPull = (r: ChargeRow) =>
  SHOPIFY_PAYOUT_TYPES.includes((r.type ?? '').toLowerCase()) && /\bshopify\b/i.test(r.counterparty ?? '')

const isRelayCard = (r: ChargeRow) => r.source === 'relay' && (r.type ?? '').toLowerCase() === 'card'

/** "Relay · checking", "Revolut": a short name for the bank column. */
export function bankLabel(accountKey: string): string {
  const [head, ...rest] = accountKey.split('.')
  const tail = rest.join('.')
  if (/revolut/i.test(accountKey)) return 'Revolut'
  const bank = head === 'relay' ? 'Relay' : head === 'wise' ? 'Wise' : head.startsWith('airwallex') ? 'Airwallex' : head
  return tail ? `${bank} · ${tail}` : bank
}

/** Does every filter of the rule hold for the row? skipCard ignores the card filter. */
function ruleHolds(rule: ChargeRule, r: ChargeRow, skipCard = false): boolean {
  if (rule.extId !== null && rule.extId !== r.extId) return false
  if (!skipCard && rule.cardId !== null && rule.cardId !== r.cardId) return false
  if (rule.accountKey !== null && rule.accountKey !== r.accountKey) return false
  if (rule.match !== null && !haystack(r).includes(rule.match.trim().toLowerCase())) return false
  if (rule.amountUsd !== null && (r.amountUsd === null || !sameMoney(Math.abs(r.amountUsd), Math.abs(rule.amountUsd)))) return false
  if (rule.occurredOn !== null && rule.occurredOn !== r.day) return false
  return true
}

export function ruleSpecificity(rule: ChargeRule): number {
  let s = 0
  if (rule.extId !== null) s += WEIGHT.extId
  if (rule.cardId !== null) s += WEIGHT.cardId
  if (rule.amountUsd !== null) s += WEIGHT.amountUsd
  if (rule.occurredOn !== null) s += WEIGHT.occurredOn
  if (rule.accountKey !== null) s += WEIGHT.accountKey
  if (rule.match !== null) s += WEIGHT.match
  return s
}

/** The rule that decides the row: most specific; on a tie exclude, then the older rule. */
export function bestRule(r: ChargeRow, rules: ChargeRule[]): ChargeRule | null {
  let best: ChargeRule | null = null
  let bestS = -1
  for (const rule of rules) {
    if (!ruleHolds(rule, r)) continue
    const s = ruleSpecificity(rule)
    const better = s > bestS
      || (s === bestS && best !== null && (
        (rule.action === 'exclude' && best.action === 'include')
        || (rule.action === best.action && rule.id < best.id)))
    if (better) { best = rule; bestS = s }
  }
  return best
}

// ─── Returned debits ──────────────────────────────────────────────────────────

/**
 * Relay records a returned ACH as a separate credit (status 'returned'); the
 * debit stays settled. Each such credit cancels one debit of the same source,
 * bank account, counterparty and amount, dated on or before it and at most
 * RETURN_PAIR_DAYS earlier. Pairs are one to one, oldest first. Returns the
 * rowKey of both sides.
 */
export function pairReturned(rows: ChargeRow[]): Set<string> {
  const paired = new Set<string>()
  const credits = rows
    .filter(r => r.amountUsd !== null && r.amountUsd > 0 && !!r.status && /return/i.test(r.status))
    .sort((a, b) => a.day.localeCompare(b.day) || a.extId.localeCompare(b.extId))
  const debits = rows
    .filter(r => r.amountUsd !== null && r.amountUsd < 0 && countable({ source: r.source, status: r.status, rawCategory: r.rawCategory, extId: r.extId }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.extId.localeCompare(b.extId))
  for (const c of credits) {
    const cp = (c.counterparty ?? '').trim().toLowerCase()
    const d = debits.find(x => !paired.has(rowKey(x))
      && x.source === c.source && x.accountKey === c.accountKey
      && (x.counterparty ?? '').trim().toLowerCase() === cp
      && sameMoney(Math.abs(x.amountUsd as number), c.amountUsd as number)
      && x.day <= c.day
      && (dayMs(c.day) - dayMs(x.day)) / 86_400_000 <= RETURN_PAIR_DAYS)
    if (d) { paired.add(rowKey(d)); paired.add(rowKey(c)) }
  }
  return paired
}

// ─── Resolution ───────────────────────────────────────────────────────────────

/**
 * Decide every debit with day in [from, to]. Rows outside the window (the
 * loader reads 10 days past `to` for returned credits) are only used to pair
 * returns. A row with no owner and no include rule is dropped (no decision).
 */
export function resolveAccountCharges(
  rows: ChargeRow[], rules: ChargeRule[], bankKeys: BankKeys, cards: FinanceCard[], range: { from: string; to: string },
): Decision[] {
  const returned = pairReturned(rows)
  const cardById = new Map(cards.map(c => [c.cardId, c]))
  const cardRules = rules.filter(r => r.cardId !== null)
  const out: Decision[] = []

  for (const r of rows) {
    if (r.day < range.from || r.day > range.to) continue
    if (!isDebit(r)) continue
    // 1. not money that moved
    if (!countable({ source: r.source, status: r.status, rawCategory: r.rawCategory, extId: r.extId })) continue

    const owner = bankKeys[r.accountKey] ?? null
    const cardLast4 = r.cardId ? cardById.get(r.cardId)?.last4 ?? null : null
    const base = { row: r, cardLast4, ruleId: null as number | null, ruleKey: null as string | null }
    const cat = r.category ?? 'Sem categoria'

    // 2. came back
    if (returned.has(rowKey(r))) { out.push({ ...base, verdict: 'out', userId: owner, reason: 'devolvido', category: cat }); continue }
    // 3. Meta is in the engine already; nothing overrides this
    if (META_RE.test(haystack(r))) { out.push({ ...base, verdict: 'out', userId: owner, reason: 'meta', category: cat }); continue }
    // …and so are the refunds and chargebacks Shopify Payments pulls from the bank
    if (isShopifyPaymentsPull(r)) { out.push({ ...base, verdict: 'out', userId: owner, reason: 'shopify_payments', category: cat }); continue }

    // 4. the owner's rules
    const rule = bestRule(r, rules)
    if (rule) {
      const withRule = { ...base, ruleId: rule.id, ruleKey: rule.key, category: rule.category ?? cat }
      if (rule.action === 'exclude') { out.push({ ...withRule, verdict: 'out', userId: owner, reason: 'regra' }); continue }
      const target = rule.userId ?? owner
      if (!target) continue
      if (r.amountUsd === null) { out.push({ ...withRule, verdict: 'check', userId: target, reason: 'sem valor em US$' }); continue }
      out.push({ ...withRule, verdict: 'in', userId: target, reason: 'regra' })
      continue
    }

    // 5. card guard: a Relay card row must name a known card before it counts
    if (isRelayCard(r)) {
      if (!r.cardId && cardRules.some(cr => ruleHolds(cr, r, true))) {
        if (owner) out.push({ ...base, verdict: 'check', userId: owner, reason: 'cartão não lido', category: cat })
        continue
      }
      if (r.cardId && !cardById.has(r.cardId)) {
        if (owner) out.push({ ...base, verdict: 'check', userId: owner, reason: 'cartão desconhecido', category: cat })
        continue
      }
    }

    // 6. the bank account's owner
    if (!owner) continue
    if (r.kind && (OUT_KINDS as readonly string[]).includes(r.kind)) {
      out.push({ ...base, verdict: 'out', userId: owner, reason: r.kind as DecisionReason, category: cat })
      continue
    }
    // 7. never counted as 0
    if (r.amountUsd === null) { out.push({ ...base, verdict: 'check', userId: owner, reason: 'sem valor em US$', category: cat }); continue }
    out.push({ ...base, verdict: 'in', userId: owner, reason: 'padrão', category: cat })
  }
  return out
}

// ─── Summary ──────────────────────────────────────────────────────────────────

function item(d: Decision): ChargeItem {
  return {
    source: d.row.source,
    extId: d.row.extId,
    date: d.row.day,
    counterparty: (d.row.counterparty || d.row.description || '(sem nome)').trim(),
    category: d.category,
    accountKey: d.row.accountKey,
    bankLabel: bankLabel(d.row.accountKey),
    cardLast4: d.cardLast4,
    amount: d.row.amountUsd === null ? null : fromCents(Math.abs(cents(d.row.amountUsd))),
    by: d.reason === 'regra' ? 'regra' : 'padrão',
    ruleKey: d.ruleKey,
  }
}

export function emptyAccountCharges(userId: string): AccountCharges {
  return { userId, total: 0, count: 0, items: [], checks: { count: 0, total: 0, rows: [] }, out: [] }
}

/** Per account: the list and its total, what needs a look, and what stayed out (by reason). */
export function summarize(decisions: Decision[]): Map<string, AccountCharges> {
  const acc = new Map<string, { a: AccountCharges; inC: number; checkC: number; out: Map<string, { count: number; c: number }> }>()
  const get = (userId: string) => {
    let x = acc.get(userId)
    if (!x) { x = { a: emptyAccountCharges(userId), inC: 0, checkC: 0, out: new Map() }; acc.set(userId, x) }
    return x
  }
  const ordered = [...decisions].sort((a, b) => a.row.day.localeCompare(b.row.day) || a.row.extId.localeCompare(b.row.extId))
  for (const d of ordered) {
    if (!d.userId) continue
    const x = get(d.userId)
    const c = d.row.amountUsd === null ? 0 : Math.abs(cents(d.row.amountUsd))
    if (d.verdict === 'in') {
      x.a.items.push(item(d)); x.inC += c
    } else if (d.verdict === 'check') {
      const { by: _by, ...rest } = item(d)
      x.a.checks.rows.push({ ...rest, reason: CHECK_LABEL[d.reason] ?? d.reason }); x.checkC += c
    } else {
      const g = x.out.get(d.reason) ?? { count: 0, c: 0 }
      g.count += 1; g.c += c
      x.out.set(d.reason, g)
    }
  }
  const result = new Map<string, AccountCharges>()
  for (const [userId, x] of acc) {
    x.a.total = fromCents(x.inC)
    x.a.count = x.a.items.length
    x.a.checks.count = x.a.checks.rows.length
    x.a.checks.total = fromCents(x.checkC)
    x.a.out = [...x.out.entries()]
      .map(([reason, g]) => ({ reason: reason as DecisionReason, label: OUT_LABEL[reason] ?? reason, count: g.count, total: fromCents(g.c) }))
      .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))
    result.set(userId, x.a)
  }
  return result
}
