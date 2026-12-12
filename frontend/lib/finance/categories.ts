import { daysBetween, todayInTz } from '../engine/dates'

/**
 * Pure rules for the owner's bank movements: what a row is (kind), which
 * category it goes to, and how transfers pair up. No database here, so every
 * rule is testable; transactions.ts loads the rows and applies these.
 *
 * Kinds (finance_transactions.kind):
 *
 *   expense          money spent outside (personal or company), by category
 *   income           money received from outside that is not a store payout
 *   internal         between the owner's own accounts (and currency
 *                    conversions, and card rows the card feed already details)
 *   withdrawal       partner withdrawal: equal legs to the owner and the partner
 *   reimbursement    owner (or partner) paid back from a 50% account, no equal leg
 *   third_party_ads  ads the owner runs for other companies on the Airwallex
 *                    card (debits), and what those companies pay back (credits)
 *   supplier         paid to a store's supplier
 *   ads              the operation's own ad spend (Meta, TikTok)
 *   payout           a store payout landing in the bank
 *   fx               currency loss and bank fees ('Câmbio e taxas')
 *
 * finance_category_rules.kind holds either one of the kinds above (the row
 * becomes that kind and category) or an account marker, used for transfers:
 *
 *   owner_account    an account of the owner himself (his Wise or Airwallex
 *                    company). rule.operation_key = the operation it lands in
 *                    ('wise' / 'airwallex'), which money-in-transit uses.
 *   partner_account  the partner's account (or where the partner's half is kept)
 *   own_account      another account inside the owner's own world (a Relay
 *                    sub-account, Wise → Airwallex): always internal.
 *                    rule.operation_key = destination operation, as above.
 *
 * The rules with the owner's companies and people are seeded outside the
 * repo; the code only knows company names of vendors (Facebook, Shopify…).
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export type TxSource = 'relay' | 'revolut' | 'wise' | 'airwallex' | 'airwallex_card'
export const TX_SOURCES: TxSource[] = ['relay', 'revolut', 'wise', 'airwallex', 'airwallex_card']

export interface TxInput {
  source: TxSource
  extId: string
  accountKey: string
  occurredAt: string
  amount: number
  currency: string
  counterparty?: string
  description?: string
  mcc?: string | null
  rawCategory?: string | null
  status?: string | null
  raw?: unknown
}

export type TxKind = 'expense' | 'income' | 'internal' | 'withdrawal' | 'reimbursement'
  | 'third_party_ads' | 'supplier' | 'ads' | 'payout' | 'fx'
export const TX_KINDS: TxKind[] = ['expense', 'income', 'internal', 'withdrawal', 'reimbursement', 'third_party_ads', 'supplier', 'ads', 'payout', 'fx']

export type AccountRuleKind = 'owner_account' | 'partner_account' | 'own_account'
export const ACCOUNT_RULE_KINDS: AccountRuleKind[] = ['owner_account', 'partner_account', 'own_account']

export interface CategoryRule {
  /** Lowercase substring of counterparty or description. */
  match: string
  category: string
  kind: string
  operationKey: string | null
}

/** What the classifier needs from a row. amount is signed (− = money out). */
export interface ClassifiableTx {
  source: string
  accountKey: string
  amount: number
  counterparty: string
  description: string
  mcc: string | null
  rawCategory: string | null
}

export interface Classification {
  kind: TxKind
  category: string
  /** Set only by an owner's rule that moves the row to another operation. */
  operationKey?: string | null
  by: 'rule' | 'builtin' | 'account'
}

/** A transfer to the owner or the partner from a shared account: decided by pairing. */
export interface TransferMark { transfer: 'owner' | 'partner'; toOperation: string | null }

export type SingleResult = Classification | TransferMark | null

export const isTransferMark = (r: SingleResult): r is TransferMark => !!r && 'transfer' in r

// ─── Categories ───────────────────────────────────────────────────────────────

export const CAT = {
  metaAds: 'Anúncios (Meta)',
  tiktokAds: 'Anúncios (TikTok)',
  thirdPartyAds: 'Anúncios para terceiros',
  shopify: 'Shopify e apps',
  ai: 'Plataformas de IA',
  software: 'Software e assinaturas',
  fx: 'Câmbio e taxas',
  conversion: 'Conversão de moeda',
  card: 'Cartão (detalhado no extrato do cartão)',
  transfer: 'Transferência entre contas',
  withdrawal: 'Retirada de sócio',
  reimbursement: 'Reembolso de despesa',
  payout: 'Repasse da Shopify',
  delivery: 'Delivery',
} as const

export const PERSONAL_CATEGORIES = new Set<string>([
  'Restaurantes e bares', 'Mercado', 'Farmácia', 'Roupas', 'Beleza e barbearia', 'Lavanderia',
  'Saúde', 'Academia e esporte', 'Transporte', 'Free shop', 'Lazer', CAT.delivery,
])

/** 'Pessoal' for the owner's own spending, 'Empresa' for everything else. */
export function categoryGroup(category: string | null): 'Pessoal' | 'Empresa' {
  return category && PERSONAL_CATEGORIES.has(category) ? 'Pessoal' : 'Empresa'
}

/** Card spending by merchant category code (only on the owner's card). */
const MCC_CATEGORY: Record<string, string> = {
  '5812': 'Restaurantes e bares', '5813': 'Restaurantes e bares', '5814': 'Restaurantes e bares',
  '5411': 'Mercado', '5499': 'Mercado',
  '5912': 'Farmácia',
  '5651': 'Roupas', '5691': 'Roupas', '5699': 'Roupas',
  '7230': 'Beleza e barbearia',
  '7211': 'Lavanderia',
  '8021': 'Saúde', '8011': 'Saúde', '8062': 'Saúde',
  '7997': 'Academia e esporte', '7941': 'Academia e esporte',
  '4121': 'Transporte',
  '5309': 'Free shop',
  '8299': 'Lazer', '7999': 'Lazer',
}

// Vendor names. Word-bounded so "coffee" is not a fee and "online" is not LINE.
export const META_RE = /facebk|facebook|\bmeta (ads|platforms)\b|\bfb ads\b/
const TIKTOK_RE = /tiktok\s*\*?\s*(ads|business|for business)|ads\.tiktok|bytedance|\btt\s*ads\b/
const SHOPIFY_RE = /shopify/
const SHOPIFY_PAYOUT_RE = /payment from shopify|shopify/
const AI_RE = /\b(higgsfield|openai|chatgpt|anthropic|claude(\.ai)?|elevenlabs|eleven labs|midjourney|runway(ml)?|kling|heygen|suno|perplexity|cursor|anysphere|arcads|creatify|synthesia|ideogram|leonardo\.ai|krea|pika|magnific|topaz labs|gemini)\b/
const SOFTWARE_RE = /\b(klaviyo|notion|manychat|typeform|hostinger|godaddy|cloudflare|pacdora|dropshipbot|line|canva|capcut|zapier|slack|figma|adobe|dropbox|github|vercel|railway|namecheap|loom|calendly|grammarly|1password|google\s*\*?\s*(one|workspace|gsuite)|gsuite)\b/
const DELIVERY_RE = /\bifd\*|ifood|99food|\brappi\b|uber\s*eats|ubereats/
const CONVERSION_RE = /^conversion/i
const FEE_RAW_RE = /(^|_)fee(s)?($|_)/i
const FEE_DESC_RE = /^(wise |bank )?fees?\b/

const haystack = (tx: Pick<ClassifiableTx, 'counterparty' | 'description'>) => `${tx.counterparty} ${tx.description}`.toLowerCase()

export function operationFromAccountKey(accountKey: string): string | null {
  const head = accountKey.split('.')[0]
  return ['relay', 'epoch', 'wise', 'airwallex', 'mokoo'].includes(head) ? head : null
}

/** Longest match wins: "meta ads brasil" beats "meta". */
function findRule(tx: ClassifiableTx, rules: CategoryRule[], kinds: (k: string) => boolean): CategoryRule | null {
  const h = haystack(tx)
  let best: CategoryRule | null = null
  for (const r of rules) {
    const m = r.match.trim().toLowerCase()
    if (m.length < 3 || !kinds(r.kind) || !h.includes(m)) continue
    if (!best || m.length > best.match.trim().length) best = r
  }
  return best
}

export function matchAccountRule(tx: ClassifiableTx, rules: CategoryRule[]): CategoryRule | null {
  return findRule(tx, rules, k => (ACCOUNT_RULE_KINDS as string[]).includes(k))
}

/** The vendor and card rules that need no configuration. */
export function builtinClassify(tx: ClassifiableTx): Classification | null {
  const h = haystack(tx)
  const out = tx.amount < 0
  const card = tx.source === 'airwallex_card'
  const raw = tx.rawCategory ?? ''
  const c = (kind: TxKind, category: string): Classification => ({ kind, category, by: 'builtin' })

  // Bank mechanics first: these are not purchases whatever the text says.
  if (tx.source === 'airwallex' && /^issuing_/i.test(raw)) return c('internal', CAT.card)
  if (CONVERSION_RE.test(raw) || /^converted\b/.test(tx.description.toLowerCase())) return c('internal', CAT.conversion)
  if (FEE_RAW_RE.test(raw) || FEE_DESC_RE.test(tx.description.toLowerCase())) return c('fx', CAT.fx)

  // A credit outside the card is a transfer whose reference may say anything
  // ("tiktok", a person's name): only the payout rule reads it. On the card a credit
  // is a merchant refund and keeps the merchant's category.
  if (!out && !card) return SHOPIFY_PAYOUT_RE.test(h) ? c('payout', CAT.payout) : null

  if (META_RE.test(h)) return card ? c('third_party_ads', CAT.thirdPartyAds) : c('ads', CAT.metaAds)
  if (TIKTOK_RE.test(h)) return c('ads', CAT.tiktokAds)
  if (SHOPIFY_RE.test(h)) return c('expense', CAT.shopify)
  if (AI_RE.test(h)) return c('expense', CAT.ai)
  if (SOFTWARE_RE.test(h)) return c('expense', CAT.software)
  if (DELIVERY_RE.test(h)) return c('expense', CAT.delivery)
  if (card && tx.mcc && MCC_CATEGORY[tx.mcc]) return c('expense', MCC_CATEGORY[tx.mcc])
  return null
}

/**
 * One row on its own: the owner's rules, then the account markers, then the
 * built-ins. A transfer to the owner or partner out of a shared account comes
 * back as a TransferMark: only the pairing with other rows can say whether it
 * is a withdrawal or a reimbursement.
 *
 * shareOf(operation) is the owner's share (1 when unknown).
 */
export function classifyOne(tx: ClassifiableTx, rules: CategoryRule[], shareOf: (op: string | null) => number): SingleResult {
  const rule = findRule(tx, rules, k => (TX_KINDS as string[]).includes(k))
  if (rule) return { kind: rule.kind as TxKind, category: rule.category, operationKey: rule.operationKey, by: 'rule' }

  const acct = matchAccountRule(tx, rules)
  if (acct) {
    const op = operationFromAccountKey(tx.accountKey)
    const shared = shareOf(op) < 1
    if (tx.amount >= 0) {
      // money arriving from the owner's own accounts is a transfer; from the partner, it is his call
      return acct.kind === 'partner_account' ? null : { kind: 'internal', category: CAT.transfer, by: 'account' }
    }
    if (acct.kind === 'own_account') return { kind: 'internal', category: CAT.transfer, by: 'account' }
    if (acct.kind === 'owner_account') return shared ? { transfer: 'owner', toOperation: acct.operationKey } : { kind: 'internal', category: CAT.transfer, by: 'account' }
    if (acct.kind === 'partner_account' && shared) return { transfer: 'partner', toOperation: null }
    return null
  }
  return builtinClassify(tx)
}

// ─── Withdrawal pairing ───────────────────────────────────────────────────────

export interface TransferLeg {
  id: number
  occurredAt: string
  /** Positive USD amount that left. */
  amountUsd: number
  operation: string | null
  target: 'owner' | 'partner'
}

export const PAIR_TOLERANCE = 0.01
export const PAIR_DAYS = 1

const spDay = (iso: string) => todayInTz('America/Sao_Paulo', new Date(iso))
const dayGap = (a: string, b: string) => {
  const [x, y] = [spDay(a), spDay(b)].sort()
  return daysBetween(x, y) - 1
}
const within = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b))

/**
 * A partner withdrawal is always split equally: one leg to the owner and an
 * equal one (±1%) to the partner, from the same operation, the same day ±1.
 * A leg with no equal twin is a reimbursement of an expense someone paid from
 * his own pocket. Each leg pairs at most once, closest amount then closest time.
 */
export function pairWithdrawals(legs: TransferLeg[]): Map<number, 'withdrawal' | 'reimbursement'> {
  const out = new Map<number, 'withdrawal' | 'reimbursement'>()
  const partners = legs.filter(l => l.target === 'partner')
  const used = new Set<number>()
  const owners = legs.filter(l => l.target === 'owner').sort((a, b) => b.amountUsd - a.amountUsd || a.occurredAt.localeCompare(b.occurredAt))
  for (const o of owners) {
    let best: TransferLeg | null = null
    for (const p of partners) {
      if (used.has(p.id) || p.operation !== o.operation) continue
      if (!within(o.amountUsd, p.amountUsd, PAIR_TOLERANCE) || dayGap(o.occurredAt, p.occurredAt) > PAIR_DAYS) continue
      if (!best) { best = p; continue }
      const d = Math.abs(p.amountUsd - o.amountUsd) - Math.abs(best.amountUsd - o.amountUsd)
      const t = Math.abs(Date.parse(p.occurredAt) - Date.parse(o.occurredAt)) - Math.abs(Date.parse(best.occurredAt) - Date.parse(o.occurredAt))
      if (d < 0 || (d === 0 && t < 0)) best = p
    }
    if (best) {
      used.add(best.id)
      out.set(o.id, 'withdrawal')
      out.set(best.id, 'withdrawal')
    } else {
      out.set(o.id, 'reimbursement')
    }
  }
  for (const p of partners) if (!used.has(p.id)) out.set(p.id, 'reimbursement')
  return out
}

// ─── Transfers in flight ──────────────────────────────────────────────────────

export interface OutgoingTransfer {
  id: number
  source: string
  extId: string
  occurredAt: string
  /** Positive USD amount that left. */
  amountUsd: number
  fromOperation: string
  toOperation: string
  counterparty: string
  description: string
}

export interface IncomingTransfer { id: number; occurredAt: string; amountUsd: number; operation: string | null }

export const TRANSIT_TOLERANCE = 0.02
export const TRANSIT_ARRIVAL_DAYS = 7
export const TRANSIT_LOOKBACK_DAYS = 10
/** Bank clocks and time zones disagree by hours: an arrival stamped a little before the departure still counts. */
const SKEW_MS = 12 * 3600_000
const DAY_MS = 24 * 3600_000

/**
 * Each outgoing transfer to the owner's Wise or Airwallex with the incoming
 * row that is its other end: same USD amount ±2% (conversion and fees eat a
 * little), into the destination operation, within 7 days after. Oldest
 * transfer first, closest amount wins; each arrival is used once.
 */
export function matchTransfers(outs: OutgoingTransfer[], ins: IncomingTransfer[], tolerance = TRANSIT_TOLERANCE): Map<number, number> {
  const matched = new Map<number, number>()
  const used = new Set<number>()
  for (const o of [...outs].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))) {
    const t0 = Date.parse(o.occurredAt)
    let best: IncomingTransfer | null = null
    for (const i of ins) {
      if (used.has(i.id) || i.operation !== o.toOperation) continue
      const t = Date.parse(i.occurredAt)
      if (t < t0 - SKEW_MS || t > t0 + TRANSIT_ARRIVAL_DAYS * DAY_MS) continue
      if (!within(o.amountUsd, i.amountUsd, tolerance)) continue
      if (!best || Math.abs(i.amountUsd - o.amountUsd) < Math.abs(best.amountUsd - o.amountUsd)
        || (Math.abs(i.amountUsd - o.amountUsd) === Math.abs(best.amountUsd - o.amountUsd) && t < Date.parse(best.occurredAt))) best = i
    }
    if (best) { used.add(best.id); matched.set(o.id, best.id) }
  }
  return matched
}

/**
 * Transfers that left in the last 10 days and have not arrived yet. Older
 * transfers passed in still take their arrivals first, so a slow one landing
 * now is not credited to a newer transfer of the same amount.
 */
export function pendingTransfers(outs: OutgoingTransfer[], ins: IncomingTransfer[], now: Date): OutgoingTransfer[] {
  const since = now.getTime() - TRANSIT_LOOKBACK_DAYS * DAY_MS
  const matched = matchTransfers(outs, ins)
  return outs.filter(o => Date.parse(o.occurredAt) >= since && !matched.has(o.id))
}

/**
 * Money already left the source: settled/completed (and the like), or no
 * status at all — a statement line (Wise) only exists once it happened.
 */
export function leftSource(status: string | null | undefined): boolean {
  if (status === null || status === undefined || status.trim() === '') return true
  return /^(settled|completed?|posted|cleared|booked|paid|sent|outgoing_payment_sent)$/i.test(status.trim())
}

/**
 * Money already out of the source balance the Finanças counts. Revolut takes
 * an outgoing transfer off the balance while it is still `pending` (seen
 * 11/12: 10,677.50 after two pending $500 transfers), so for Revolut a
 * pending transfer has left too; elsewhere only a settled one has.
 */
export function leftSourceBalance(source: string, status: string | null | undefined): boolean {
  if (leftSource(status)) return true
  return source === 'revolut' && /^pending$/i.test((status ?? '').trim())
}

/**
 * A row that moved money (not a declined, cancelled, reversed or returned
 * attempt, nor a card hold). extId is optional: callers that have it also drop
 * Relay card holds stored before the push stopped sending them.
 */
export function countable(tx: { source: string; status: string | null; rawCategory: string | null; extId?: string | null }): boolean {
  if (tx.status && /fail|declin|cancel|revers|revert|reject|void|expired|return/i.test(tx.status)) return false
  // A card authorization is a hold; the clearing row is the charge.
  if (tx.source === 'airwallex_card' && tx.rawCategory && /authori[sz]ation/i.test(tx.rawCategory)) return false
  if (tx.source === 'relay' && ((tx.extId && /^authori[sz]ation#/i.test(tx.extId)) || (tx.rawCategory && /^authori[sz]ation$/i.test(tx.rawCategory)))) return false
  return true
}

// ─── Currency conversion loss ─────────────────────────────────────────────────

export interface ConversionLeg { id: number; amount: number; currency: string; amountUsd: number | null; occurredAt: string; accountKey: string }

/** The id that ties a conversion's sell and buy rows together, from the bank's raw row. */
export function conversionKey(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  for (const k of ['conversion_id', 'source_id', 'referenceNumber', 'reference_number']) {
    const v = r[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number') return String(v)
  }
  return null
}

/**
 * Dollars lost in one conversion: the sold side at the day's reference rate
 * minus what was bought. Null unless there is exactly one sell and one buy in
 * different currencies, both priced.
 */
export function conversionLoss(legs: ConversionLeg[]): { loss: number; sell: ConversionLeg; buy: ConversionLeg } | null {
  const sells = legs.filter(l => l.amount < 0)
  const buys = legs.filter(l => l.amount > 0)
  if (sells.length !== 1 || buys.length !== 1) return null
  const [sell, buy] = [sells[0], buys[0]]
  if (sell.currency === buy.currency || sell.amountUsd === null || buy.amountUsd === null) return null
  return { loss: round2(Math.abs(sell.amountUsd) - buy.amountUsd), sell, buy }
}

// ─── Input ────────────────────────────────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const optStr = (v: unknown, max: number): string | null => {
  const s = str(v, max)
  return s ? s : null
}

/**
 * One row from a reader or the PC task, or null when it cannot be stored.
 * Unknown fields are ignored; long text is cut, never refused.
 */
export function parseTxInput(v: unknown): TxInput | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  if (typeof r.source !== 'string' || !(TX_SOURCES as string[]).includes(r.source)) return null
  const extId = str(r.extId, 200)
  if (!extId) return null
  if (typeof r.accountKey !== 'string' || !/^[a-z0-9_.-]{1,60}$/.test(r.accountKey)) return null
  if (typeof r.occurredAt !== 'string' || Number.isNaN(Date.parse(r.occurredAt))) return null
  const amount = typeof r.amount === 'number' ? r.amount : typeof r.amount === 'string' && r.amount.trim() !== '' ? Number(r.amount) : NaN
  if (!Number.isFinite(amount) || Math.abs(amount) >= 1e11) return null
  if (typeof r.currency !== 'string' || !/^[A-Za-z]{3}$/.test(r.currency.trim())) return null
  const mccRaw = typeof r.mcc === 'number' ? String(r.mcc) : r.mcc
  const mcc = typeof mccRaw === 'string' && /^\d{3,4}$/.test(mccRaw.trim()) ? mccRaw.trim().padStart(4, '0') : null
  let raw: unknown = r.raw
  if (raw !== undefined) {
    // a raw body too large to keep is dropped, not the row
    try { if (JSON.stringify(raw).length > 20_000) raw = undefined } catch { raw = undefined }
  }
  return {
    source: r.source as TxSource,
    extId,
    accountKey: r.accountKey,
    occurredAt: new Date(Date.parse(r.occurredAt)).toISOString(),
    amount: round2(amount),
    currency: r.currency.trim().toUpperCase(),
    counterparty: str(r.counterparty, 300),
    description: str(r.description, 500),
    mcc,
    rawCategory: optStr(r.rawCategory, 100),
    status: optStr(r.status, 40),
    raw,
  }
}

/**
 * A short name to group by: "FACEBK *VGPEFD2NT4" and "SHOPIFY* 611624486" are
 * one merchant each, not one per charge. A tail with spaces is a real name
 * ("IFD*SOME RESTAURANT") and stays.
 */
export function counterpartyLabel(counterparty: string, description = ''): string {
  const name = (counterparty || description || '').trim()
  if (!name) return '(sem nome)'
  const m = /^(.+?)\s*\*\s*(\S+)$/.exec(name)
  if (m && /\d/.test(m[2])) return m[1].trim()
  return name
}
