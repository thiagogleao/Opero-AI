import type { TxInput } from '../transactions'
import { fetchJson, ReaderError, sumInUsd, type RateFn, type ReaderResult, type ReaderLine } from './index'

/**
 * Wise, read with the owner's personal API token (read-only). Wise needs no
 * fixed IP, so the server reads it directly.
 *
 * Balances: GET /v4/profiles/{id}/balances, one line per profile (business
 * and personal), profile id in line.config.profileId. Movements: the USD
 * balance statement, which Wise allows for the business profile only — the
 * personal one answers 403 (SCA), and that is expected, not an error.
 */

const BASE = 'https://api.wise.com'

function token(): string {
  const t = process.env.WISE_TOKEN?.trim()
  if (!t) throw new ReaderError('WISE_TOKEN não configurado no servidor')
  return t
}

/** Profile ids are numeric; anything else in the config is a typo, not something to put in a URL. */
export function profileIdOf(config: Record<string, unknown>): string {
  const v = config?.profileId
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
  if (!/^\d{1,15}$/.test(s)) throw new ReaderError('linha da Wise sem profileId válido')
  return s
}

function statusError(status: number, what: string): ReaderError {
  if (status === 401) return new ReaderError('a Wise recusou o token (vencido ou revogado?)', status)
  if (status === 403) return new ReaderError(`a Wise negou acesso a ${what}`, status)
  if (status === 404) return new ReaderError(`a Wise não achou ${what}`, status)
  if (status === 429) return new ReaderError('a Wise limitou as chamadas (429)', status)
  return new ReaderError(`a Wise respondeu HTTP ${status} em ${what}`, status)
}

async function get(path: string, what: string): Promise<unknown> {
  const r = await fetchJson(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token()}` } }, 'a Wise')
  if (!r.ok) throw statusError(r.status, what)
  return r.json
}

export interface WiseBalance { id: number; currency: string; type: string; value: number }

export function parseWiseBalances(json: unknown): WiseBalance[] {
  if (!Array.isArray(json)) throw new ReaderError('resposta inesperada da Wise (saldos)')
  return json.map((b: Record<string, unknown>) => {
    const amount = (b.amount ?? {}) as { value?: unknown; currency?: unknown }
    return {
      id: Number(b.id), type: String(b.type ?? 'STANDARD'),
      currency: String(amount.currency ?? b.currency ?? 'USD').toUpperCase(),
      value: Number(amount.value),
    }
  })
}

async function balances(profileId: string): Promise<WiseBalance[]> {
  return parseWiseBalances(await get(`/v4/profiles/${profileId}/balances?types=STANDARD,SAVINGS`, 'os saldos do perfil'))
}

/** One profile's balances (standard and savings, every currency) in USD. */
export async function readWise(config: Record<string, unknown>, deps: { rate: RateFn }): Promise<ReaderResult> {
  const list = await balances(profileIdOf(config))
  const sum = await sumInUsd(list.map(b => ({ currency: b.currency, amount: b.value, label: b.type })), deps.rate)
  return {
    valueUsd: sum.usd,
    detail: { byCurrency: sum.items.map(i => ({ type: i.label ?? 'STANDARD', currency: i.currency, amount: i.amount, usd: i.usd })) },
  }
}

// ─── Movements ────────────────────────────────────────────────────────────────

interface WiseStatementTx {
  type?: string
  date?: string
  amount?: { value?: number; currency?: string }
  referenceNumber?: string
  details?: {
    type?: string; description?: string; senderName?: string; paymentReference?: string
    recipient?: { name?: string }; merchant?: { name?: string; category?: string; categoryCode?: string }
  }
}

/**
 * A statement row as a movement. The amount is already the whole effect on
 * the balance (fees included, negative for DEBIT). A transfer and its refund
 * share the reference number, so the type joins the id.
 */
export function normalizeWiseTx(t: WiseStatementTx, accountKey: string): TxInput | null {
  const value = Number(t.amount?.value)
  if (!t.date || !Number.isFinite(value) || value === 0) return null
  const occurredAt = new Date(t.date)
  if (Number.isNaN(occurredAt.getTime())) return null
  const debit = String(t.type).toUpperCase() === 'DEBIT'
  const amount = debit ? -Math.abs(value) : value
  const d = t.details ?? {}
  const ref = t.referenceNumber || `${occurredAt.toISOString()}:${amount}`
  return {
    source: 'wise',
    extId: `${ref}:${String(t.type ?? '').toUpperCase()}`,
    accountKey,
    occurredAt: occurredAt.toISOString(),
    amount,
    currency: String(t.amount?.currency ?? 'USD').toUpperCase(),
    counterparty: (d.merchant?.name || d.recipient?.name || d.senderName || '').trim(),
    description: (d.description || d.paymentReference || '').trim(),
    mcc: d.merchant?.categoryCode ?? null,
    rawCategory: d.merchant?.category ?? d.type ?? null,
    status: null,
    raw: t,
  }
}

/**
 * USD statement of every Wise line whose profile allows it. A 403 (the
 * personal profile) is skipped quietly; any other failure fails the source.
 */
export async function wiseStatementTransactions(lines: Pick<ReaderLine, 'key' | 'config'>[], from: Date, to: Date): Promise<TxInput[]> {
  const out: TxInput[] = []
  for (const line of lines) {
    const profileId = profileIdOf(line.config)
    const usd = (await balances(profileId)).find(b => b.currency === 'USD' && b.type === 'STANDARD')
    if (!usd || !Number.isFinite(usd.id)) continue
    const qs = new URLSearchParams({ currency: 'USD', intervalStart: from.toISOString(), intervalEnd: to.toISOString(), type: 'COMPACT' })
    const r = await fetchJson(`${BASE}/v1/profiles/${profileId}/balance-statements/${usd.id}/statement.json?${qs}`,
      { headers: { Authorization: `Bearer ${token()}` } }, 'a Wise')
    if (r.status === 403) continue // personal profile: Wise demands SCA for statements
    if (!r.ok) throw statusError(r.status, 'o extrato')
    const txs = ((r.json ?? {}) as { transactions?: WiseStatementTx[] }).transactions ?? []
    for (const t of txs) {
      const n = normalizeWiseTx(t, line.key)
      if (n) out.push(n)
    }
  }
  return out
}
