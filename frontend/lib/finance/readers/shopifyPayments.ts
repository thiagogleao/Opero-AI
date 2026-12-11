import type { ShopifyPaymentsDetail } from '../core'
import { adminApiUrl, mintClientCredentialsToken, normalizeShopDomain } from '../../integrations/shopify'
import { fetchJson, ReaderError, round2, sumInUsd, type MoneyItem, type RateFn, type ReaderLine, type ReaderResult } from './index'

/**
 * A store's money still at Shopify, in USD:
 *
 *   Payments balance        not yet in any payout
 * + reserve held            withheld by Shopify, released after ~90 days
 * + payouts SCHEDULED       created, not yet sent to the bank
 * + payouts IN_TRANSIT      sent, not yet landed
 *
 * The four do not overlap. The balance is the sum of every balance
 * transaction (checked to the cent on EPOCH and CAMP HALLOW over the whole
 * history), and when Shopify creates a payout it books a negative TRANSFER
 * row for it at once: the charges of a SCHEDULED payout and its TRANSFER
 * cancel inside the balance (seen on EPOCH, MOKOO and Hibikura on 10/12).
 * Reserve withholdings are negative rows too. So the balance already
 * excludes both, and adding them back counts each dollar once.
 *
 * Reserve = −Σ (RESERVED_FUNDS_WITHDRAWAL + RESERVED_FUNDS_REVERSAL) over the
 * whole history. Shopify filters by transaction_type, so it is ~5 pages on
 * EPOCH instead of 30, but it still only changes slowly: it is recomputed
 * when the last good reading's reserve is over 6 h old, and reused otherwise.
 *
 * Money comes in each field's own currency. Hibikura is a JPY store whose
 * Payments account settles in USD; whatever the code says is converted.
 */

export const PAYOUTS_KEPT = 25
const RESERVE_REFRESH_MS = 6 * 3600_000
/** A reserve older than this is not reused when the walk fails: the reading fails instead. */
const RESERVE_FALLBACK_MS = 24 * 3600_000
const RESERVE_MAX_PAGES = 80
const RESERVE_FILTER = 'transaction_type:RESERVED_FUNDS_WITHDRAWAL OR transaction_type:RESERVED_FUNDS_REVERSAL'

// ─── Pure parts ───────────────────────────────────────────────────────────────

export interface Money { amount: string | number; currencyCode: string }
export interface RawPayout { id: string; issuedAt: string; status: string; net: Money }

/** Whether this reading must walk the reserve again. */
export function reserveIsStale(prev: Partial<ShopifyPaymentsDetail> | null | undefined, now: Date = new Date()): boolean {
  if (!prev || typeof prev.reserve !== 'number' || !Number.isFinite(prev.reserve) || !prev.reserveAt) return true
  const at = Date.parse(prev.reserveAt)
  return Number.isNaN(at) || now.getTime() - at > RESERVE_REFRESH_MS
}

/** When the walk fails: reuse the previous reserve only if it is from the last 24 h. */
export function reserveFallback(prev: Partial<ShopifyPaymentsDetail> | null | undefined, now: Date = new Date()): { reserve: number; reserveAt: string } | null {
  if (!prev || typeof prev.reserve !== 'number' || !prev.reserveAt) return null
  const at = Date.parse(prev.reserveAt)
  if (Number.isNaN(at) || now.getTime() - at > RESERVE_FALLBACK_MS) return null
  return { reserve: prev.reserve, reserveAt: prev.reserveAt }
}

/** Reserve rows (net, signed) grouped by currency, test rows dropped. Negated later: withheld is negative. */
export function reserveRows(nodes: { type: string; test?: boolean; net: Money }[]): MoneyItem[] {
  const by = new Map<string, number>()
  for (const n of nodes) {
    if (n.test || !/^RESERVED_FUNDS/.test(n.type)) continue
    const cur = n.net.currencyCode.toUpperCase()
    by.set(cur, (by.get(cur) ?? 0) + Number(n.net.amount))
  }
  return [...by].map(([currency, amount]) => ({ currency, amount }))
}

/** YYYY-MM-DD of an instant in the store's timezone. */
export function storeDate(iso: string, tz: string): string {
  let zone = 'UTC'
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); zone = tz } catch { /* unknown zone: UTC */ }
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: zone })
}

/** Payouts in USD, newest first as Shopify sends them, with what is still on the way. */
export async function convertPayouts(raw: RawPayout[], tz: string, rate: RateFn): Promise<{
  payouts: ShopifyPaymentsDetail['payouts']; scheduled: number; inTransit: number
}> {
  const payouts: ShopifyPaymentsDetail['payouts'] = []
  for (const p of raw.slice(0, PAYOUTS_KEPT)) {
    const usd = (await sumInUsd([{ currency: p.net.currencyCode, amount: Number(p.net.amount) }], rate)).usd
    payouts.push({ id: p.id.split('/').pop() ?? p.id, status: p.status, date: storeDate(p.issuedAt, tz), amount: usd })
  }
  const sum = (status: string) => round2(payouts.filter(p => p.status === status).reduce((s, p) => s + p.amount, 0))
  return { payouts, scheduled: sum('SCHEDULED'), inTransit: sum('IN_TRANSIT') }
}

export function paymentsValue(d: Pick<ShopifyPaymentsDetail, 'balance' | 'reserve' | 'scheduled' | 'inTransit'>): number {
  return round2(d.balance + d.reserve + d.scheduled + d.inTransit)
}

// ─── Credentials ──────────────────────────────────────────────────────────────

export interface TenantAuth {
  id: string
  domain: string | null
  token: string | null
  clientId: string | null
  clientSecret: string | null
  timezone: string | null
}

/** The columns the collector uses (app/collectors/shopify_auth.py); read only, never written here. */
export async function loadTenantAuth(ids: string[]): Promise<Map<string, TenantAuth>> {
  const out = new Map<string, TenantAuth>()
  if (!ids.length) return out
  const { query } = await import('../../db')
  const rows = await query<{ id: string; shopify_domain: string | null; token: string | null; client_id: string | null; client_secret: string | null; timezone: string | null }>(
    `SELECT id, shopify_domain, NULLIF(shopify_access_token, '') AS token,
            NULLIF(shopify_client_id, '') AS client_id, NULLIF(shopify_client_secret, '') AS client_secret, timezone
       FROM tenants WHERE id = ANY($1)`, [ids])
  for (const r of rows) {
    out.set(r.id, { id: r.id, domain: r.shopify_domain, token: r.token, clientId: r.client_id, clientSecret: r.client_secret, timezone: r.timezone })
  }
  return out
}

/** Minted tokens, in memory only (~23 h). The database token belongs to the Python collector. */
const minted = new Map<string, { token: string; until: number }>()

/** Clear minted tokens (tests). */
export function resetMintedTokens(): void { minted.clear() }

interface Auth {
  domain: string
  /** Token to try first. */
  token: string | null
  /** Mints a fresh one (client credentials), or null when this store cannot. */
  mint: (() => Promise<string>) | null
}

function minter(cacheKey: string, domain: string, clientId: string, clientSecret: string): () => Promise<string> {
  return async () => {
    const r = await mintClientCredentialsToken(domain, clientId, clientSecret)
    if (!r.ok) throw new ReaderError(`não consegui um token novo da Shopify: ${r.reason}`)
    const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN
    const until = Math.min(Number.isFinite(exp) ? exp - 3600_000 : Infinity, Date.now() + 23 * 3600_000)
    minted.set(cacheKey, { token: r.token, until })
    return r.token
  }
}

function cachedMint(cacheKey: string): string | null {
  const c = minted.get(cacheKey)
  if (c && c.until > Date.now()) return c.token
  if (c) minted.delete(cacheKey)
  return null
}

/**
 * Lines with config.app use a separate Dev Dashboard app whose keys live in
 * env (`${app}_SHOPIFY_DOMAIN` / `_CLIENT_ID` / `_CLIENT_SECRET`); the rest
 * use the tenant's stored token, re-minted in memory if Shopify refuses it.
 */
export function resolveAuth(line: Pick<ReaderLine, 'key' | 'config'>, tenant: TenantAuth | undefined, env: NodeJS.ProcessEnv = process.env): Auth {
  const app = line.config?.app
  if (app !== undefined) {
    if (typeof app !== 'string' || !/^[A-Z][A-Z0-9_]{0,39}$/.test(app)) throw new ReaderError('config.app inválido')
    const domain = normalizeShopDomain(env[`${app}_SHOPIFY_DOMAIN`])
    const clientId = env[`${app}_SHOPIFY_CLIENT_ID`]?.trim()
    const clientSecret = env[`${app}_SHOPIFY_CLIENT_SECRET`]?.trim()
    if (!domain || !clientId || !clientSecret) throw new ReaderError(`chaves do app ${app} não configuradas no servidor`)
    const key = `app:${app}`
    return { domain, token: cachedMint(key), mint: minter(key, domain, clientId, clientSecret) }
  }
  if (!tenant) throw new ReaderError('linha sem loja (tenant) cadastrada')
  const domain = normalizeShopDomain(tenant.domain)
  if (!domain) throw new ReaderError('loja sem domínio da Shopify')
  const key = `tenant:${tenant.id}`
  const mint = tenant.clientId && tenant.clientSecret ? minter(key, domain, tenant.clientId, tenant.clientSecret) : null
  return { domain, token: cachedMint(key) ?? tenant.token, mint }
}

// ─── Admin API ────────────────────────────────────────────────────────────────

class TokenRefused extends ReaderError {}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function gqlOnce(domain: string, token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetchJson(adminApiUrl(domain, '/graphql.json'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
      body: JSON.stringify({ query, variables }),
    }, 'a Shopify')
    const body = (r.json ?? {}) as { data?: Record<string, unknown>; errors?: { extensions?: { code?: string } }[] }
    const throttled = r.status === 429 || (Array.isArray(body.errors) && body.errors.some(e => e?.extensions?.code === 'THROTTLED'))
    if (throttled && attempt < 4) { await sleep(1500 * (attempt + 1)); continue }
    if (r.status === 401) throw new TokenRefused('a Shopify recusou o token (401)', 401)
    if (r.status === 402) throw new ReaderError('loja suspensa na Shopify (HTTP 402)', 402)
    if (r.status === 403) throw new ReaderError('a Shopify negou acesso (faltam escopos de Payments?)', 403)
    if (r.status === 404) throw new ReaderError('loja não encontrada na Shopify (404)', 404)
    if (throttled) throw new ReaderError('a Shopify limitou as chamadas (THROTTLED)')
    if (!r.ok) throw new ReaderError(`a Shopify respondeu HTTP ${r.status}`, r.status)
    if (Array.isArray(body.errors) && body.errors.length) {
      const denied = body.errors.some(e => e?.extensions?.code === 'ACCESS_DENIED')
      throw new ReaderError(denied ? 'o token não tem os escopos de Shopify Payments' : 'a Shopify recusou a consulta')
    }
    if (!body.data) throw new ReaderError('resposta inesperada da Shopify')
    return body.data
  }
}

/** A GraphQL client for one store that mints and retries once when the token is refused. */
function client(auth: Auth) {
  let token = auth.token
  let reminted = false
  return async (query: string, variables: Record<string, unknown> = {}) => {
    if (!token) {
      if (!auth.mint) throw new ReaderError('loja sem token da Shopify')
      token = await auth.mint(); reminted = true
    }
    try {
      return await gqlOnce(auth.domain, token, query, variables)
    } catch (err) {
      if (!(err instanceof TokenRefused) || reminted || !auth.mint) throw err
      token = await auth.mint(); reminted = true
      return gqlOnce(auth.domain, token, query, variables)
    }
  }
}

const MAIN_QUERY = `query FinancePayments($n: Int!) {
  shop { ianaTimezone }
  shopifyPaymentsAccount {
    balance { amount currencyCode }
    payouts(first: $n, reverse: true) { nodes { id issuedAt status net { amount currencyCode } } }
  }
}`

const RESERVE_QUERY = `query FinanceReserve($after: String, $q: String) {
  shopifyPaymentsAccount {
    balanceTransactions(first: 250, after: $after, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { type test net { amount currencyCode } }
    }
  }
}`

type Gql = ReturnType<typeof client>

async function walkReserve(gql: Gql, rate: RateFn): Promise<number> {
  const nodes: { type: string; test?: boolean; net: Money }[] = []
  let after: string | null = null
  for (let page = 0; ; page++) {
    if (page >= RESERVE_MAX_PAGES) throw new ReaderError('reserva: histórico longo demais para ler')
    const data = await gql(RESERVE_QUERY, { after, q: RESERVE_FILTER })
    const conn = (data.shopifyPaymentsAccount as { balanceTransactions?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: typeof nodes } } | null)?.balanceTransactions
    if (!conn) throw new ReaderError('reserva: a Shopify não devolveu as transações')
    nodes.push(...conn.nodes)
    if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break
    after = conn.pageInfo.endCursor
  }
  return round2(-(await sumInUsd(reserveRows(nodes), rate)).usd)
}

export interface PaymentsReading extends ShopifyPaymentsDetail {
  /** The reserve walk failed this time and the previous reserve was reused. */
  reserveError?: string
}

export async function readShopifyPayments(
  line: Pick<ReaderLine, 'key' | 'config'>,
  tenant: TenantAuth | undefined,
  deps: { rate: RateFn; previous?: Partial<ShopifyPaymentsDetail> | null; now?: Date },
): Promise<ReaderResult> {
  const now = deps.now ?? new Date()
  const gql = client(resolveAuth(line, tenant))

  const data = await gql(MAIN_QUERY, { n: PAYOUTS_KEPT })
  const account = data.shopifyPaymentsAccount as { balance: Money[]; payouts: { nodes: RawPayout[] } } | null
  if (!account) throw new ReaderError('loja sem Shopify Payments')
  const tz = (data.shop as { ianaTimezone?: string } | null)?.ianaTimezone || tenant?.timezone || 'UTC'

  const balance = (await sumInUsd((account.balance ?? []).map(b => ({ currency: b.currencyCode, amount: Number(b.amount) })), deps.rate)).usd
  const { payouts, scheduled, inTransit } = await convertPayouts(account.payouts?.nodes ?? [], tz, deps.rate)

  let reserve: number
  let reserveAt: string
  let reserveError: string | undefined
  if (reserveIsStale(deps.previous, now)) {
    try {
      reserve = await walkReserve(gql, deps.rate)
      reserveAt = now.toISOString()
    } catch (err) {
      const fallback = reserveFallback(deps.previous, now)
      if (!fallback || err instanceof TokenRefused) throw err
      ;({ reserve, reserveAt } = fallback)
      reserveError = err instanceof ReaderError ? err.message : 'reserva não lida'
    }
  } else {
    reserve = deps.previous!.reserve as number
    reserveAt = deps.previous!.reserveAt as string
  }

  const detail: PaymentsReading = { balance, reserve, scheduled, inTransit, payouts, reserveAt, ...(reserveError ? { reserveError } : {}) }
  return { valueUsd: paymentsValue(detail), detail }
}
