import crypto from 'crypto'
import { query } from '../db'
import { todayInTz } from '../engine/dates'
import { GRAPH_VERSION } from '../integrations/facebook'
import { usdRate } from '../sync/fx'

const round2 = (n: number) => Math.round(n * 100) / 100
const financeToday = () => todayInTz('America/Sao_Paulo')

export interface MetaAccountOwed {
  accountId: string
  name: string
  tenantId: string
  store: string
  currency: string
  status: number | null
  /** Spend Meta has not billed yet, in USD. */
  owedUsd: number
  /** When this amount was read (an unread account keeps its last good one). */
  readAt?: string
}

export interface MetaOwed {
  total: number
  accounts: MetaAccountOwed[]
  /** Ad accounts no token could read (named, so nothing is silently zero). */
  unread: { accountId: string; store: string; tenantId: string; reason: string }[]
  at: string
}

// ─── Meta: spend not billed yet ───────────────────────────────────────────────

/** Currencies Meta counts in whole units (its "offset" 1); the rest in cents. */
const WHOLE_UNIT_CURRENCIES = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND'])

export function metaMinorToMajor(raw: string | number, currency: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  return WHOLE_UNIT_CURRENCIES.has(currency.toUpperCase()) ? n : n / 100
}

interface AdAccountSource {
  accountId: string
  tenantId: string
  store: string
  token: string
  appId: string | null
  appSecret: string | null
}

/**
 * The app secret to sign with, by the collector's rule (collect_recent.py): a
 * store whose token comes from another Meta app signs with that app's secret
 * or not at all; otherwise the store's secret, else the server's.
 */
export function signingSecret(storeAppId: string | null, storeSecret: string | null, envAppId: string | undefined, envSecret: string | undefined): string | null {
  if (storeAppId && storeAppId !== envAppId) return storeSecret || null
  return storeSecret || envSecret || null
}

async function adAccountSources(): Promise<AdAccountSource[]> {
  const rows = await query<{ account_id: string; tenant_id: string; store: string; token: string; app_id: string | null; app_secret: string | null }>(
    `SELECT a.account_id, t.id AS tenant_id, COALESCE(t.shop_name, t.shopify_domain, t.id) AS store, a.token,
            t.facebook_app_id AS app_id, t.facebook_app_secret AS app_secret
       FROM tenants t
       JOIN LATERAL (
         SELECT t.fb_ad_account_id AS account_id, t.fb_access_token AS token, 0 AS ord
          WHERE t.fb_ad_account_id IS NOT NULL AND t.fb_access_token IS NOT NULL
         UNION ALL
         SELECT f.fb_ad_account_id, f.fb_access_token, 1 FROM tenant_fb_accounts f WHERE f.tenant_id = t.id
       ) a ON true
      WHERE t.archived_at IS NULL
      ORDER BY a.ord, t.created_at, t.id`)
  return rows.map(r => ({
    accountId: r.account_id.startsWith('act_') ? r.account_id : `act_${r.account_id}`,
    tenantId: r.tenant_id, store: r.store, token: r.token, appId: r.app_id, appSecret: r.app_secret,
  }))
}

type GraphAccount = { name?: string; currency?: string; balance?: string; account_status?: number }

async function readBalance(src: AdAccountSource): Promise<{ ok: true; body: GraphAccount } | { ok: false; reason: string }> {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${src.accountId}`)
  url.searchParams.set('fields', 'name,currency,balance,account_status')
  const secret = signingSecret(src.appId, src.appSecret, process.env.FACEBOOK_APP_ID, process.env.FACEBOOK_APP_SECRET)
  if (secret) url.searchParams.set('appsecret_proof', crypto.createHmac('sha256', secret).update(src.token).digest('hex'))
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${src.token}` }, signal: AbortSignal.timeout(20_000), cache: 'no-store' })
    const body = await res.json().catch(() => ({})) as GraphAccount & { error?: { code?: number; message?: string } }
    if (!res.ok || body.error) {
      const code = body.error?.code ?? res.status
      // Messages can echo the token; keep only the code.
      return { ok: false, reason: `Meta recusou (código ${code})` }
    }
    return { ok: true, body }
  } catch {
    return { ok: false, reason: 'sem resposta do Meta' }
  }
}

const META_TTL_MS = 10 * 60_000
const g = globalThis as unknown as { __operoMetaOwed?: { at: number; value: MetaOwed } | null }

/**
 * What Meta will still bill, per ad account, tagged with the store it belongs
 * to (core.ts puts each store in its operation and applies the share). An account several stores can read is read
 * once (the first token that works). Cached 10 minutes.
 */
export async function metaOwed(opts: { fresh?: boolean } = {}): Promise<MetaOwed> {
  const cached = g.__operoMetaOwed
  if (!opts.fresh && cached && Date.now() - cached.at < META_TTL_MS) return cached.value

  // The last read, good or partial: an account that fails this time keeps its
  // previous owed amount (still listed as unread) instead of counting as $0.
  const prev = cached?.value ?? null
  const sources = await adAccountSources()

  const byAccount = new Map<string, AdAccountSource[]>()
  for (const s of sources) byAccount.set(s.accountId, [...(byAccount.get(s.accountId) ?? []), s])

  const today = financeToday()
  const accounts: MetaAccountOwed[] = []
  const unread: MetaOwed['unread'] = []
  let readNow = 0
  await Promise.all([...byAccount.entries()].map(async ([accountId, srcs]) => {
    let last = 'sem token'
    for (const src of srcs) {
      const r = await readBalance(src)
      if (!r.ok) { last = r.reason; continue }
      const currency = (r.body.currency || 'USD').toUpperCase()
      const major = metaMinorToMajor(r.body.balance ?? 0, currency)
      const rate = await usdRate(currency, today, { fetchMissing: true })
      if (rate === null) { last = `sem câmbio para ${currency}`; break }
      const owner = srcs[0] // the account's own store (primary row first)
      const owedUsd = round2(major * rate)
      accounts.push({
        accountId, name: r.body.name || accountId, tenantId: owner.tenantId, store: owner.store, currency,
        status: r.body.account_status ?? null, owedUsd, readAt: new Date().toISOString(),
      })
      readNow++
      return
    }
    const before = prev?.accounts.find(a => a.accountId === accountId)
    if (before) {
      accounts.push(before)
      last = `${last}; mantido o valor lido antes`
    }
    unread.push({ accountId, store: srcs[0].store, tenantId: srcs[0].tenantId, reason: last })
  }))

  accounts.sort((a, b) => b.owedUsd - a.owedUsd)
  const owing = accounts.filter(a => a.owedUsd > 0)
  const value: MetaOwed = {
    total: round2(owing.reduce((s, a) => s + a.owedUsd, 0)),
    accounts,
    unread,
    at: new Date().toISOString(),
  }
  // every account failed: keep the last cached read (it expires on its own clock)
  if (readNow > 0 || !prev) g.__operoMetaOwed = { at: Date.now(), value }
  return value
}
