import type { TxInput } from '../transactions'
import { fetchJson, ReaderError, sumInUsd, type RateFn, type ReaderResult } from './index'

/**
 * Airwallex, read with the owner's API key (AIRWALLEX_CLIENT_ID +
 * AIRWALLEX_API_KEY). The key may be locked to the IP of his PC; then the
 * server is refused and the line says so — the fallback is the PC task
 * pushing the value (core.ts PUSHABLE).
 *
 * The money is in two accounts: cash and yield (yield money is left out of
 * balances/current unless account_type=yield is asked for). Both count.
 *
 * Per currency the value is available + pending, i.e. total minus reserved:
 * reserved is what pending card authorisations hold, money already spent
 * that the card movements will show once they clear.
 */

const BASE = 'https://api.airwallex.com'
const IP_REFUSED = 'Airwallex recusou este servidor (IP não liberado?)'

let session: { token: string; until: number } | null = null

/** Clear the cached session (tests). */
export function resetAirwallexSession(): void { session = null }

function mentionsIp(json: unknown): boolean {
  const j = (json ?? {}) as { code?: unknown; message?: unknown; error?: unknown }
  return /\bip\b|whitelist|allowlist|allow list|white list/i.test(`${j.code ?? ''} ${j.message ?? ''} ${j.error ?? ''}`)
}

/** The safe message for a refused call; the body is inspected, never echoed. */
export function airwallexError(status: number, json: unknown, what: string): ReaderError {
  if (status === 403 || mentionsIp(json)) return new ReaderError(IP_REFUSED, status)
  if (status === 401) return new ReaderError('Airwallex recusou o acesso (chave inválida ou IP não liberado)', status)
  if (status === 429) return new ReaderError('Airwallex limitou as chamadas (429)', status)
  return new ReaderError(`Airwallex respondeu HTTP ${status} em ${what}`, status)
}

async function login(): Promise<string> {
  if (session && session.until > Date.now()) return session.token
  const id = process.env.AIRWALLEX_CLIENT_ID?.trim()
  const key = process.env.AIRWALLEX_API_KEY?.trim()
  if (!id || !key) throw new ReaderError('chaves da Airwallex não configuradas no servidor')
  const r = await fetchJson(`${BASE}/api/v1/authentication/login`, {
    method: 'POST', headers: { 'x-client-id': id, 'x-api-key': key, 'content-type': 'application/json' }, body: '{}',
  }, 'a Airwallex')
  const body = (r.json ?? {}) as { token?: string; expires_at?: string }
  if (!r.ok || !body.token) throw airwallexError(r.status, r.json, 'login')
  // the session lasts 30 min; renew 5 min early
  const exp = Date.parse(body.expires_at ?? '')
  session = { token: body.token, until: (Number.isFinite(exp) ? exp : Date.now() + 30 * 60_000) - 5 * 60_000 }
  return body.token
}

async function get(path: string, what: string): Promise<unknown> {
  const token = await login()
  const r = await fetchJson(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } }, 'a Airwallex')
  if (r.status === 401) session = null // a stale session: the next run logs in again
  if (!r.ok) throw airwallexError(r.status, r.json, what)
  return r.json
}

export interface AirwallexBalanceRow { currency: string; amount: number }

export function parseAirwallexBalances(json: unknown): AirwallexBalanceRow[] {
  const list = Array.isArray(json) ? json : (json as { items?: unknown[] } | null)?.items
  if (!Array.isArray(list)) throw new ReaderError('resposta inesperada da Airwallex (saldos)')
  return list.map((b: Record<string, unknown>) => {
    const available = Number(b.available_amount ?? 0)
    const pending = Number(b.pending_amount ?? 0)
    const amount = Number.isFinite(available) && Number.isFinite(pending) ? available + pending : NaN
    return { currency: String(b.currency ?? '').toUpperCase(), amount }
  }).filter(b => b.currency)
}

/** Cash + yield, every currency, in USD. */
export async function readAirwallex(deps: { rate: RateFn }): Promise<ReaderResult> {
  const [cashJson, yieldJson] = await Promise.all([
    get('/api/v1/balances/current?account_type=cash', 'saldos (caixa)'),
    get('/api/v1/balances/current?account_type=yield', 'saldos (yield)'),
  ])
  const [cash, yld] = await Promise.all([
    sumInUsd(parseAirwallexBalances(cashJson).map(b => ({ ...b, label: 'cash' })), deps.rate),
    sumInUsd(parseAirwallexBalances(yieldJson).map(b => ({ ...b, label: 'yield' })), deps.rate),
  ])
  return {
    valueUsd: Math.round((cash.usd + yld.usd) * 100) / 100,
    detail: {
      cash: cash.usd,
      yield: yld.usd,
      byCurrency: [...cash.items, ...yld.items].map(i => ({ account: i.label, currency: i.currency, amount: i.amount, usd: i.usd })),
    },
  }
}

// ─── Movements ────────────────────────────────────────────────────────────────

const PAGE_SIZE = 100
const MAX_PAGES = 50
const WINDOW_DAYS = 30

/** [from, to) split in windows of at most 30 days: Airwallex pages badly over long spans. */
export function dateWindows(from: Date, to: Date, days = WINDOW_DAYS): [string, string][] {
  const out: [string, string][] = []
  for (let a = from.getTime(); a < to.getTime(); a += days * 86_400_000) {
    out.push([new Date(a).toISOString(), new Date(Math.min(a + days * 86_400_000, to.getTime())).toISOString()])
  }
  return out
}

/** Every item of a list endpoint over [from, to): page_num from 0, stop on a short page, dedupe by id. */
async function listAll<T>(path: string, from: Date, to: Date, idOf: (t: T) => string, what: string): Promise<T[]> {
  const seen = new Map<string, T>()
  for (const [a, b] of dateWindows(from, to)) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const qs = new URLSearchParams({ from_created_at: a, to_created_at: b, page_num: String(page), page_size: String(PAGE_SIZE) })
      const json = await get(`${path}?${qs}`, what) as { items?: T[] }
      const items = Array.isArray(json?.items) ? json.items : []
      for (const t of items) { const id = idOf(t); if (id && !seen.has(id)) seen.set(id, t) }
      if (items.length < PAGE_SIZE) break
    }
  }
  return [...seen.values()]
}

/** Airwallex writes offsets as +0000; Date.parse wants +00:00. */
export function airwallexInstant(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null
  const t = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

export interface AirwallexFinancialTx {
  id?: string; source_type?: string; transaction_type?: string; currency?: string; amount?: number | string
  description?: string | null; status?: string; created_at?: string; settled_at?: string | null
}

/**
 * A bank movement (deposit, payout, conversion, fee). Card purchases are
 * skipped here: they also come as issuing transactions, with the merchant
 * and its MCC, and counting both would double every purchase.
 */
export function normalizeAirwallexFinancial(t: AirwallexFinancialTx, accountKey: string): TxInput | null {
  if (!t.id) return null
  if (/^ISSUING_/i.test(t.transaction_type ?? '') || /^CARD_/i.test(t.source_type ?? '')) return null
  // A cancelled, failed or rejected movement is sent with its status, not
  // dropped: the upsert then flips a stored PENDING row and countable() stops
  // counting it. Dropping it would leave that row pending (and counted) forever.
  const amount = Number(t.amount)
  const occurredAt = airwallexInstant(t.created_at)
  if (!Number.isFinite(amount) || amount === 0 || !occurredAt) return null
  return {
    source: 'airwallex', extId: t.id, accountKey, occurredAt, amount,
    currency: String(t.currency ?? 'USD').toUpperCase(),
    counterparty: '', description: (t.description ?? '').trim(),
    mcc: null, rawCategory: t.transaction_type ?? null, status: t.status ?? null, raw: t,
  }
}

export interface AirwallexCardTx {
  transaction_id?: string; transaction_type?: string; status?: string
  billing_amount?: number | string; billing_currency?: string
  transaction_amount?: number | string; transaction_currency?: string
  transaction_date?: string; posted_date?: string
  merchant?: { name?: string; category_code?: string; city?: string; country?: string } | null
  card_nickname?: string; masked_card_number?: string
}

const CARD_DEBIT_TYPES = new Set(['CLEARING'])
const CARD_CREDIT_TYPES = new Set(['REFUND', 'ORIGINAL_CREDIT'])

/**
 * A card movement that moved money: cleared purchases (out) and refunds
 * (in), approved only. Authorisations are skipped — a pending one becomes a
 * CLEARING row later, a failed one never moved anything. Amounts are in the
 * card's billing currency (USD), the money that left the account.
 */
export function normalizeAirwallexCard(t: AirwallexCardTx, accountKey: string): TxInput | null {
  const type = String(t.transaction_type ?? '').toUpperCase()
  if (!t.transaction_id || String(t.status ?? '').toUpperCase() !== 'APPROVED') return null
  const debit = CARD_DEBIT_TYPES.has(type)
  if (!debit && !CARD_CREDIT_TYPES.has(type)) return null
  const billed = Number(t.billing_amount)
  const occurredAt = airwallexInstant(t.transaction_date) ?? airwallexInstant(t.posted_date)
  if (!Number.isFinite(billed) || billed === 0 || !occurredAt) return null
  const local = t.transaction_currency && t.transaction_currency !== t.billing_currency
    ? ` (${Math.abs(Number(t.transaction_amount))} ${t.transaction_currency})` : ''
  return {
    source: 'airwallex_card', extId: t.transaction_id, accountKey, occurredAt,
    amount: debit ? -Math.abs(billed) : Math.abs(billed),
    currency: String(t.billing_currency ?? 'USD').toUpperCase(),
    counterparty: (t.merchant?.name ?? '').trim(),
    description: `${type === 'CLEARING' ? 'Compra no cartão' : 'Estorno no cartão'}${local}`,
    mcc: t.merchant?.category_code ?? null,
    rawCategory: type, status: t.status ?? null, raw: t,
  }
}

export async function airwallexFinancialTransactions(accountKey: string, from: Date, to: Date): Promise<TxInput[]> {
  const items = await listAll<AirwallexFinancialTx>('/api/v1/financial_transactions', from, to, t => t.id ?? '', 'movimentos')
  return items.map(t => normalizeAirwallexFinancial(t, accountKey)).filter((t): t is TxInput => t !== null)
}

export async function airwallexCardTransactions(accountKey: string, from: Date, to: Date): Promise<TxInput[]> {
  const items = await listAll<AirwallexCardTx>('/api/v1/issuing/transactions', from, to, t => t.transaction_id ?? '', 'cartão')
  return items.map(t => normalizeAirwallexCard(t, accountKey)).filter((t): t is TxInput => t !== null)
}
