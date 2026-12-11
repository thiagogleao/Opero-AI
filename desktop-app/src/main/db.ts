import { app } from 'electron'
import { join } from 'path'
import { existsSync, readFileSync } from 'fs'
import type { FinanceViewQuery, PnL, Portfolio, PortfolioPeriod, PortfolioQuery } from '../preload'

/**
 * Data layer for Opero Finance.
 *
 * This file used to talk to Postgres directly and carry its own copy of the
 * profit calculation. Both were mistakes. The copy drifted — when the supplier
 * rate card landed it kept charging the old price and the app showed $8.4k less
 * profit for September than the mobile app did — and the connection string was
 * a write-capable production password compiled into the installer.
 *
 * Now every number comes from /api/desktop, which runs the one calculation in
 * frontend/lib/profitCalc.ts that the web and mobile apps also use. There is
 * nothing left here to drift, and no database credential to leak.
 */

const DEFAULT_BASE = 'https://opero-ai-production.up.railway.app'

/** The API base. Not a secret; overridable for local development. */
function apiBase(): string {
  return (process.env.OPERO_API_URL ?? DEFAULT_BASE).replace(/\/+$/, '')
}

/**
 * The owner-only token, shared with the mobile PWA (MOBILE_ACCESS_TOKEN).
 * It lives outside the bundle on purpose: in the environment, or in the app's
 * own state file, never in source and never in the installer.
 */
function apiToken(): string | null {
  const fromEnv = process.env.OPERO_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    const file = join(app.getPath('userData'), 'opero-finance', 'state.json')
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>
    const t = typeof raw.apiToken === 'string' ? raw.apiToken.trim() : ''
    return t || null
  } catch {
    return null
  }
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      'Opero Finance nao esta configurado.\n\n' +
      'Abra o arquivo:\n' +
      join(app.getPath('userData'), 'opero-finance', 'state.json') + '\n\n' +
      'e adicione a chave "apiToken" com o valor de MOBILE_ACCESS_TOKEN ' +
      '(o mesmo segredo do app mobile). Depois reabra o aplicativo.'
    )
    this.name = 'MissingTokenError'
  }
}

async function api<T>(params: Record<string, string>, path = '/api/desktop'): Promise<T> {
  const token = apiToken()
  if (!token) throw new MissingTokenError()

  const url = new URL(path, apiBase())
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)

  const res = await fetch(url, {
    headers: { 'x-mobile-token': token },
    signal: AbortSignal.timeout(30_000),
  })

  if (res.status === 404) {
    // mobileAuth deliberately answers 404 rather than 401, so it leaks nothing
    // about what is missing. For us it means exactly one thing.
    throw new Error('Token recusado pelo servidor. Confira "apiToken" no state.json.')
  }
  if (!res.ok) throw new Error(`API ${res.status} em ${params.action ?? '?'}`)
  return (await res.json()) as T
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Tenant      { id: string; shopify_domain: string; display_name: string; timezone: string }
export interface StoreStats  { tenantId: string; displayName: string; domain: string; orders: number; revenue: number; cogs: number; fees: number; fbSpend: number; profit: number; margin: number; configured: boolean }
export interface DailyPoint  { date: string; revenue: number; profit: number; fbSpend: number }
export interface Alert       { level: 'error' | 'warning' | 'info'; store: string; message: string }

/** Mirrors ProfitSummary in frontend/lib/profitCalc.ts. */
interface ProfitSummary {
  configured: boolean
  orderCount: number
  totalRevenue: number
  netProfit: number
  margin: number
  fbSpend: number
  totalCogs: number      // already includes packaging
  totalShipping: number
  totalFees: number
}

// ─── Cache ────────────────────────────────────────────────────────────────────

/**
 * Short-lived response cache. It only spares the API repeated identical calls
 * while a page re-renders; anything longer made the app disagree with the web
 * dashboard for minutes after a settings change. The refresh button clears it.
 */
const CACHE_TTL = 60 * 1000
const _cache   = new Map<string, { at: number; value: unknown }>()
const _pending = new Map<string, Promise<unknown>>()
/** Bumped by invalidateCache: an answer asked for before it is not kept. */
let _generation = 0

async function cached<T>(key: string, load: () => Promise<T>, ttl = CACHE_TTL): Promise<T> {
  const hit = _cache.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.value as T
  const inflight = _pending.get(key)
  if (inflight) return inflight as Promise<T>

  const gen = _generation
  const p = load()
    .then(v => {
      if (gen === _generation) { _cache.set(key, { at: Date.now(), value: v }); _pending.delete(key) }
      return v
    })
    .catch(e => { if (gen === _generation) _pending.delete(key); throw e })
  _pending.set(key, p)
  return p
}

export function invalidateCache(tenantId?: string) {
  // A request already on its way started before the click: Atualizar must
  // not join it, nor let it refill the cache when it lands.
  _generation++
  _pending.clear()
  if (!tenantId) { _cache.clear(); return }
  for (const k of [..._cache.keys()]) if (k.includes(tenantId)) _cache.delete(k)
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function getTenants(): Promise<Tenant[]> {
  return cached('tenants', async () => {
    const rows = await api<{
      id: string; shopify_domain: string; shop_name: string | null; timezone: string | null
    }[]>({ action: 'tenants' })

    const label = (r: { shop_name: string | null; shopify_domain: string }) =>
      r.shop_name ?? r.shopify_domain?.replace('.myshopify.com', '') ?? 'Loja'

    // Clone stores legitimately share a Shopify name, which would render as two
    // identical rows. Append the handle only where names actually collide.
    const counts = new Map<string, number>()
    for (const r of rows) counts.set(label(r), (counts.get(label(r)) ?? 0) + 1)

    return rows.map(r => ({
      id: r.id,
      shopify_domain: r.shopify_domain,
      display_name: (counts.get(label(r)) ?? 0) > 1
        ? `${label(r)} (${r.shopify_domain.replace('.myshopify.com', '')})`
        : label(r),
      timezone: r.timezone ?? 'UTC',
    }))
  })
}

function toStoreStats(tenant: Tenant, s: ProfitSummary): StoreStats {
  return {
    tenantId: tenant.id,
    displayName: tenant.display_name,
    domain: tenant.shopify_domain,
    orders: s.orderCount,
    revenue: s.totalRevenue,
    cogs: s.totalCogs + s.totalShipping,
    fees: s.totalFees,
    fbSpend: s.fbSpend,
    profit: s.netProfit,
    margin: s.margin,
    configured: s.configured,
  }
}

export async function getStoreStats(tenant: Tenant, dateFrom: string, dateTo: string): Promise<StoreStats> {
  const s = await cached(`stats|${tenant.id}|${dateFrom}|${dateTo}`, () =>
    api<ProfitSummary>({ action: 'stats', tenantId: tenant.id, from: dateFrom, to: dateTo })
  )
  return toStoreStats(tenant, s)
}

export async function getDailyData(tenant: Tenant, days: number): Promise<DailyPoint[]> {
  const to   = new Date()
  const from = new Date(); from.setDate(from.getDate() - days)
  const dateFrom = from.toISOString().slice(0, 10)
  const dateTo   = to.toISOString().slice(0, 10)

  const res = await cached(`daily|${tenant.id}|${dateFrom}|${dateTo}`, () =>
    api<{ configured: boolean; dailyData: { date: string; revenue: number; profit: number; fbSpend: number }[] }>(
      { action: 'daily', tenantId: tenant.id, from: dateFrom, to: dateTo }
    )
  )

  // The series comes from generate_series, so each date carries a time part
  // ("2026-09-17 00:00:00+00"). The chart axis expects a plain day.
  return (res.dailyData ?? []).map(p => ({
    date: p.date.slice(0, 10),
    revenue: p.revenue,
    profit: p.profit,
    fbSpend: p.fbSpend,
  }))
}

/** A day series for one store over explicit dates (the store's own calendar). */
export async function getDailyRange(tenant: Tenant, dateFrom: string, dateTo: string): Promise<DailyPoint[]> {
  const res = await cached(`daily|${tenant.id}|${dateFrom}|${dateTo}`, () =>
    api<{ configured: boolean; dailyData: { date: string; revenue: number; profit: number; fbSpend: number }[] }>(
      { action: 'daily', tenantId: tenant.id, from: dateFrom, to: dateTo }
    ), PORTFOLIO_TTL
  )
  return (res.dailyData ?? []).map(p => ({ date: p.date.slice(0, 10), revenue: p.revenue, profit: p.profit, fbSpend: p.fbSpend }))
}

// ─── The phone's numbers ──────────────────────────────────────────────────────

/**
 * The screens read /api/mobile, the answer the phone draws, instead of working
 * out dates on this machine and summing per-store calls. Working them out here
 * is what made the app disagree: the clock was UTC (after 21:00 in Brazil
 * "today" was tomorrow), "7 dias" took in today and dropped the oldest day,
 * Glooty without costs was summed, and comparisons set a part of today against
 * the whole of yesterday. The server settles all of that once, for both.
 *
 * Kept briefer than the main cache: the phone asks again every 45 s.
 */
const PORTFOLIO_TTL = 30 * 1000

type RawPnL = Record<string, number | null>
interface RawStore {
  id: string; name: string; timezone: string; configured: boolean; archived?: boolean; storeToday?: string
  partial?: boolean; minutesCovered?: number
  firstOrderDate?: string | null
  totals: RawPnL
  comparison: { included: boolean; totals: RawPnL }
  freshness?: { orders?: { ageMinutes?: number | null } | null; ads?: { ageMinutes?: number | null } | null; stale?: boolean; failing?: boolean } | null
}
interface RawPortfolio {
  generatedAt: string; period: PortfolioPeriod
  range: { from: string; to: string }; rangeLabel: string
  anchorToday: string; anchorTimezone: string
  comparison: { from: string; to: string; short?: string; full?: string; phrase?: string; rangeText?: string; none?: string | null }
  stores: RawStore[]
  dailyJudged?: unknown[]
  daily?: unknown[]
}

const PNL_KEYS = [
  'revenue', 'orders', 'units', 'productCost', 'unitSavings', 'fees', 'shipping', 'perOrderExtras', 'variableCosts', 'contribution',
  'metaSpend', 'shopSpend', 'adSpend', 'fixedCosts', 'operatingProfit', 'adjustments', 'cashResult',
  'refunds', 'refundCount', 'chargebacks', 'chargebackFees', 'chargebackCount',
] as const

function toPnL(t: RawPnL): PnL {
  const out: Record<string, number | null> = {}
  for (const k of PNL_KEYS) out[k] = Number(t?.[k]) || 0
  out.margin = typeof t?.margin === 'number' ? t.margin : null
  out.roas = typeof t?.roas === 'number' ? t.roas : null
  return out as unknown as PnL
}

export async function getPortfolio(q: PortfolioQuery): Promise<Portfolio> {
  const params: Record<string, string> = { store: q.store || 'all', period: q.period }
  if (q.period === 'custom') { params.from = q.from ?? ''; params.to = q.to ?? '' }
  const key = `portfolio|${params.store}|${params.period}|${params.from ?? ''}|${params.to ?? ''}`
  return cached(key, async () => {
    const j = await api<RawPortfolio>(params, '/api/mobile')
    const days = (j.dailyJudged ?? j.daily ?? []) as unknown as Record<string, number | string>[]
    return {
      generatedAt: j.generatedAt,
      period: j.period,
      range: j.range,
      rangeLabel: j.rangeLabel,
      anchorToday: j.anchorToday,
      anchorTimezone: j.anchorTimezone,
      comparison: {
        from: j.comparison.from, to: j.comparison.to,
        short: j.comparison.short ?? '', full: j.comparison.full ?? '', phrase: j.comparison.phrase ?? '',
        rangeText: j.comparison.rangeText ?? '',
        none: j.comparison.none ?? null,
      },
      stores: j.stores.map(s => ({
        id: s.id, name: s.name, timezone: s.timezone, configured: !!s.configured, archived: !!s.archived,
        storeToday: s.storeToday ?? j.anchorToday,
        partial: !!s.partial, minutesCovered: typeof s.minutesCovered === 'number' ? s.minutesCovered : 1440,
        firstOrderDate: s.firstOrderDate === undefined ? null : s.firstOrderDate,
        totals: toPnL(s.totals),
        comparison: { included: !!s.comparison?.included, totals: toPnL(s.comparison?.totals ?? {}) },
        ordersAge: s.freshness?.orders?.ageMinutes ?? null,
        adsAge: s.freshness?.ads?.ageMinutes ?? null,
        stale: !!s.freshness?.stale, failing: !!s.freshness?.failing,
      })),
      daily: days.map(d => ({
        date: String(d.date).slice(0, 10),
        revenue: Number(d.revenue) || 0, orders: Number(d.orders) || 0,
        adSpend: Number(d.adSpend) || 0, metaSpend: Number(d.metaSpend) || 0,
        operatingProfit: Number(d.operatingProfit) || 0,
      })),
    }
  }, PORTFOLIO_TTL)
}

/** Stores that took no order yesterday, on the phone's calendar. */
export async function getAlerts(): Promise<Alert[]> {
  const p = await getPortfolio({ period: 'yesterday' })
  const day = p.range.to.split('-').reverse().join('/')
  return p.stores
    // A store that has never sold is not missing orders.
    .filter(s => !s.archived && s.firstOrderDate !== null && s.firstOrderDate <= p.range.to && s.totals.orders === 0)
    .map(s => ({ level: 'warning' as const, store: s.name, message: `Nenhum pedido ontem (${day})` }))
}

export async function prefetchAll(): Promise<void> {
  await Promise.all(
    (['today', 'yesterday', '7d', '30d', 'mtd', '90d'] as PortfolioPeriod[])
      .map(period => getPortfolio({ period }).catch(() => null))
  )
}

export async function testConnection(): Promise<boolean> {
  try { await getTenants(); return true } catch { return false }
}

// ─── Finanças (server: /api/mobile/finance, lib/finance.ts) ───────────────────

/**
 * The response of /api/mobile/finance, passed to the renderer as is (its
 * types live in the preload). Errors carry the server's message when it sent
 * one ("saldo inválido"), so the screen can say what was refused.
 */
async function financeCall(init: { method: 'GET' | 'POST'; body?: unknown; query?: Record<string, string> }): Promise<unknown> {
  const token = apiToken()
  if (!token) throw new MissingTokenError()
  const url = new URL('/api/mobile/finance', apiBase())
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v)
  const res = await fetch(url, {
    method: init.method,
    headers: { 'x-mobile-token': token, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(45_000),
  })
  if (res.status === 404) throw new Error('Finanças ainda não existe no servidor (ou o token foi recusado).')
  const j = await res.json().catch(() => null) as { error?: string } | null
  if (!res.ok) throw new Error(j?.error ? `Servidor: ${j.error}` : `Servidor respondeu ${res.status}`)
  return j
}

export function getFinance(fresh = false): Promise<unknown> {
  return financeCall({ method: 'GET', query: fresh ? { fresh: '1' } : {} })
}

export function financeAction(body: Record<string, unknown>): Promise<unknown> {
  return financeCall({ method: 'POST', body })
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/

/**
 * The read-only views (month's spending, profit bridge). Only the known
 * parameters are passed on: the renderer's object is not trusted to shape the
 * URL, and a bad date is refused here with a sentence instead of a 400.
 */
export function getFinanceView(q: FinanceViewQuery): Promise<unknown> {
  if (q?.view === 'expenses') {
    if (typeof q.month !== 'string' || !ISO_MONTH.test(q.month)) throw new Error('Mês inválido.')
    return financeCall({ method: 'GET', query: { view: 'expenses', month: q.month, ...(q.mine ? { mine: '1' } : {}) } })
  }
  if (q?.view === 'bridge') {
    if (typeof q.from !== 'string' || typeof q.to !== 'string' || !ISO_DAY.test(q.from) || !ISO_DAY.test(q.to) || q.from > q.to) {
      throw new Error('Período inválido.')
    }
    return financeCall({ method: 'GET', query: { view: 'bridge', from: q.from, to: q.to } })
  }
  throw new Error('Visão desconhecida.')
}
