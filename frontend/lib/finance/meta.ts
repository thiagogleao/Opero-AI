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

/**
 * Meta refused the signature: the token was issued by another Meta app than
 * the one whose secret signed it (a store can hold tokens of two apps, one per
 * ad account, but has one app id). Pure, for tests.
 */
export function badProof(error: { code?: number; message?: string } | undefined): boolean {
  return !!error && error.code === 100 && /appsecret_proof/i.test(error.message ?? '')
}

/**
 * One signed Graph GET with the source's token. When Meta says the signature
 * does not fit the token, the same read-only GET is sent once unsigned (Meta
 * takes it unless the token's app requires the proof). Errors keep only the
 * code (messages can echo the token).
 */
async function graphGet<T>(src: AdAccountSource, path: string, params: Record<string, string>): Promise<{ ok: true; body: T } | { ok: false; reason: string }> {
  const secret = signingSecret(src.appId, src.appSecret, process.env.FACEBOOK_APP_ID, process.env.FACEBOOK_APP_SECRET)
  const once = async (sign: boolean) => {
    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    if (sign && secret) url.searchParams.set('appsecret_proof', crypto.createHmac('sha256', secret).update(src.token).digest('hex'))
    const res = await fetch(url, { headers: { Authorization: `Bearer ${src.token}` }, signal: AbortSignal.timeout(20_000), cache: 'no-store' })
    const body = await res.json().catch(() => ({})) as T & { error?: { code?: number; message?: string } }
    return { res, body }
  }
  try {
    let { res, body } = await once(true)
    if (secret && badProof(body.error)) ({ res, body } = await once(false))
    if (!res.ok || body.error) return { ok: false, reason: `Meta recusou (código ${body.error?.code ?? res.status})` }
    return { ok: true, body }
  } catch {
    return { ok: false, reason: 'sem resposta do Meta' }
  }
}

const readBalance = (src: AdAccountSource) => graphGet<GraphAccount>(src, src.accountId, { fields: 'name,currency,balance,account_status' })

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

// ─── Meta: what it has already billed ─────────────────────────────────────────

export interface MetaCharge {
  /** Meta's transaction id (one per charge, used to dedupe). */
  id: string
  accountId: string
  /** When Meta billed it (ISO). */
  at: string
  currency: string
  /** In the account's currency. */
  amount: number
}

type GraphActivity = { event_type?: string; event_time?: string; extra_data?: string }

/**
 * Charges in a page of an ad account's `activities`: the events
 * `ad_account_billing_charge`, whose extra_data is a JSON string like
 * {"currency":"USD","new_value":200144,"transaction_id":"…","type":"payment_amount"}
 * (new_value in the currency's minor unit). Anything else, or a shape it does
 * not know, is skipped. Pure, for tests.
 */
export function parseBillingCharges(accountId: string, data: GraphActivity[]): MetaCharge[] {
  const out: MetaCharge[] = []
  for (const e of data) {
    if (e.event_type !== 'ad_account_billing_charge' || !e.event_time || typeof e.extra_data !== 'string') continue
    let x: { currency?: unknown; new_value?: unknown; transaction_id?: unknown; type?: unknown }
    try { x = JSON.parse(e.extra_data) } catch { continue }
    if (x.type !== undefined && x.type !== 'payment_amount') continue
    const at = Date.parse(e.event_time)
    const currency = typeof x.currency === 'string' && x.currency ? x.currency.toUpperCase() : null
    const raw = typeof x.new_value === 'number' || typeof x.new_value === 'string' ? Number(x.new_value) : NaN
    if (Number.isNaN(at) || !currency || !Number.isFinite(raw) || raw <= 0) continue
    out.push({
      id: typeof x.transaction_id === 'string' && x.transaction_id ? x.transaction_id : `${accountId}@${e.event_time}`,
      accountId, at: new Date(at).toISOString(), currency, amount: round2(metaMinorToMajor(raw, currency)),
    })
  }
  return out
}

const ACTIVITY_PAGES = 20
type UsdCharge = MetaCharge & { amountUsd: number }
type ChargeCache = Map<string, { at: number; since: string; charges: UsdCharge[] }>
const gc = globalThis as unknown as { __operoMetaCharges?: ChargeCache; __operoMetaChargesFail?: Map<string, { at: number; reason: string }> }

/**
 * What Meta billed, after `since`, to the ad accounts that belong to a store
 * (the same accounts metaOwed tags with that store), in USD, read from the
 * accounts' activity log (category BUDGET, where the billing charges sit).
 *
 * `until` (account → ISO, when that account's owed amount was read) keeps
 * this in step with the meta line: a charge after it is left out (`pending`),
 * since the owed amount being shown still contains that spend, and a cached
 * list taken before it is re-read, so a charge the owed amount has already
 * dropped is not missing here. Each charge then sits in exactly one of the two
 * lines.
 *
 * Cached 10 minutes per account; a failed read is not retried for 10 minutes
 * either (unless `fresh`). An account that cannot be read keeps its last good
 * list and is named in `unread`.
 */
export async function metaChargesSince(tenantId: string, since: string, opts: { fresh?: boolean; until?: Record<string, string> } = {}): Promise<{
  charges: UsdCharge[]
  pending: UsdCharge[]
  unread: { accountId: string; reason: string }[]
}> {
  const cache: ChargeCache = (gc.__operoMetaCharges ??= new Map())
  const fails = (gc.__operoMetaChargesFail ??= new Map())
  const sources = await adAccountSources()
  const byAccount = new Map<string, AdAccountSource[]>()
  for (const s of sources) byAccount.set(s.accountId, [...(byAccount.get(s.accountId) ?? []), s])
  // an account belongs to the store of its first source (metaOwed's rule)
  const mine = [...byAccount.entries()].filter(([, srcs]) => srcs[0].tenantId === tenantId)

  const sinceMs = Date.parse(since)
  const charges: UsdCharge[] = []
  const pending: UsdCharge[] = []
  const unread: { accountId: string; reason: string }[] = []
  await Promise.all(mine.map(async ([accountId, srcs]) => {
    const untilMs = opts.until?.[accountId] ? Date.parse(opts.until[accountId]) : NaN
    const take = (list: UsdCharge[]) => {
      for (const c of list) {
        const t = Date.parse(c.at)
        if (t <= sinceMs) continue
        if (Number.isFinite(untilMs) && t > untilMs) pending.push(c); else charges.push(c)
      }
    }
    const hit = cache.get(accountId)
    const covers = !!hit && Date.parse(hit.since) <= sinceMs
    const minAt = Math.max(Date.now() - META_TTL_MS, Number.isFinite(untilMs) ? untilMs : 0)
    if (!opts.fresh && covers && hit!.at >= minAt) { take(hit!.charges); return }
    const failed = fails.get(accountId)
    let last = 'sem token'
    if (!opts.fresh && failed && Date.now() - failed.at < META_TTL_MS) {
      last = failed.reason
    } else {
      const got = await readCharges(accountId, srcs, sinceMs)
      if (got.ok) {
        fails.delete(accountId)
        cache.set(accountId, { at: Date.now(), since, charges: got.charges })
        take(got.charges)
        return
      }
      last = got.reason
      fails.set(accountId, { at: Date.now(), reason: last })
    }
    // keep the last good list when it covers the window
    if (covers) { take(hit!.charges); last = `${last}; mantido o lido antes` }
    unread.push({ accountId, reason: last })
  }))
  const byTime = (a: UsdCharge, b: UsdCharge) => a.at.localeCompare(b.at)
  return { charges: charges.sort(byTime), pending: pending.sort(byTime), unread }
}

/** Every charge of one account after sinceMs, trying each token in turn. */
async function readCharges(accountId: string, srcs: AdAccountSource[], sinceMs: number): Promise<{ ok: true; charges: UsdCharge[] } | { ok: false; reason: string }> {
  let last = 'sem token'
  for (const src of srcs) {
    const found: MetaCharge[] = []
    let params: Record<string, string> = { fields: 'event_type,event_time,extra_data', category: 'BUDGET', since: String(Math.floor(sinceMs / 1000)), limit: '100' }
    let failed: string | null = null
    for (let page = 0; page < ACTIVITY_PAGES; page++) {
      const r = await graphGet<{ data?: GraphActivity[]; paging?: { next?: string } }>(src, `${accountId}/activities`, params)
      if (!r.ok) { failed = r.reason; break }
      const data = r.body.data ?? []
      found.push(...parseBillingCharges(accountId, data))
      const next = r.body.paging?.next
      // newest first: stop at the end, or once the page reaches back past since
      const oldest = data.length ? Date.parse(data[data.length - 1].event_time ?? '') : NaN
      if (!next || !data.length || (Number.isFinite(oldest) && oldest <= sinceMs)) break
      if (page === ACTIVITY_PAGES - 1) { failed = 'histórico longo demais'; break }
      // keep the cursor params of the next page; the token and proof are added by graphGet
      params = Object.fromEntries([...new URL(next).searchParams].filter(([k]) => k !== 'access_token' && k !== 'appsecret_proof'))
    }
    if (failed) { last = failed; continue }
    const list: UsdCharge[] = []
    const seen = new Set<string>()
    for (const c of found) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      const rate = await usdRate(c.currency, todayInTz('America/Sao_Paulo', new Date(c.at)), { fetchMissing: true })
      if (rate === null) return { ok: false, reason: `sem câmbio para ${c.currency}` }
      list.push({ ...c, amountUsd: round2(c.amount * rate) })
    }
    return { ok: true, charges: list.sort((a, b) => a.at.localeCompare(b.at)) }
  }
  return { ok: false, reason: last }
}
