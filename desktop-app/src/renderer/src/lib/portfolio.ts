import type { PnL, Portfolio, PortfolioStore } from '../../../preload'

/**
 * The phone's reading of a /api/mobile answer, so a total and its change mean
 * the same thing here. Each rule names the function it copies in
 * frontend/lib/views/verdict.ts or numberBand.ts; change them together.
 */

// ─── Money and dates ─────────────────────────────────────────────────────────

export const usd = (v: number, dec = 0) =>
  (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })

/**
 * format.ts formatMoney 'auto': cents while the value rounded to the cent is
 * under $100 ("$12.30"), whole dollars above; anything that rounds to nothing
 * is "$0" with no sign.
 */
export function usdAuto(v: number): string {
  const c = Math.round(Math.abs(v) * 100) / 100
  const withCents = c < 100
  const shown = withCents ? c : Math.round(Math.abs(v))
  if (shown === 0) return '$0'
  return usd(v < 0 ? -shown : shown, withCents ? 2 : 0)
}

/** "A", "A e B", "A, B e C". */
export const joinNames = (n: string[]) => (n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} e ${n[n.length - 1]}`)

/** A date on this machine's calendar as YYYY-MM-DD (never UTC). */
export function localIso(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return localIso(new Date(y, m - 1, d + n))
}

export function daysInMonthOf(iso: string): number {
  const [y, m] = iso.split('-').map(Number)
  return new Date(y, m, 0).getDate()
}

const SHORT_MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
export const monthShort = (iso: string) => SHORT_MONTHS[Number(iso.slice(5, 7)) - 1]

/** Eight stores, eight colours: six made MOKOO and Secret Moan share one. */
export const STORE_COLORS = ['#22c55e', '#3b82f6', '#f59e0b', '#a855f7', '#ef4444', '#06b6d4', '#ec4899', '#84cc16']

// ─── Which stores a total sums (verdict.ts judgedStores) ─────────────────────

/**
 * Alone, a store is judged as it is. In a sum, only the stores with cost
 * settings when some have them: an unconfigured store's revenue − ads is not
 * profit, so it is left out and named.
 */
export function judgedStores(stores: PortfolioStore[]): { judged: PortfolioStore[]; excluded: PortfolioStore[] } {
  const configured = stores.filter(s => s.configured)
  const onlyConfigured = stores.length > 1 && configured.length > 0 && configured.length < stores.length
  return onlyConfigured
    ? { judged: configured, excluded: stores.filter(s => !s.configured) }
    : { judged: [...stores], excluded: [] }
}

const SUM_KEYS: (keyof PnL)[] = [
  'revenue', 'orders', 'units', 'productCost', 'unitSavings', 'fees', 'shipping', 'perOrderExtras', 'variableCosts', 'contribution',
  'metaSpend', 'shopSpend', 'adSpend', 'fixedCosts', 'operatingProfit', 'adjustments', 'cashResult',
  'refunds', 'refundCount', 'chargebacks', 'chargebackFees', 'chargebackCount',
]

/** verdict.ts sumTotals: add the amounts, then work the ratios out again. */
export function sumTotals(list: PnL[]): PnL {
  const out = {} as Record<keyof PnL, number | null>
  for (const k of SUM_KEYS) out[k] = list.reduce((s, p) => s + ((p[k] as number) || 0), 0)
  const n = (k: keyof PnL) => (out[k] as number) || 0
  out.margin = n('revenue') > 0 ? (n('operatingProfit') / n('revenue')) * 100 : null
  out.roas = n('metaSpend') > 0 ? n('revenue') / n('metaSpend') : null
  return out as unknown as PnL
}

const zero = (v: number) => !(Math.abs(v) >= 0.005)

/**
 * verdict.ts isIdle: nothing happened in the window — no order, no sale, no ad
 * spend, no refund or chargeback, no fixed cost. Such a store adds nothing to a
 * sum and stays out of the like-for-like side.
 */
export function isIdle(t: PnL): boolean {
  return t.orders === 0 && zero(t.revenue) && zero(t.adSpend) && zero(t.adjustments) && zero(t.fixedCosts)
}

/**
 * verdict.ts notSellingYet → lib/period beforeFirstSale: the first order comes
 * after the window's last day and the window was idle by isIdleWindow, which
 * the verdict feeds only orders, ad spend and adjustments.
 */
export function notSellingYet(s: { totals: PnL; firstOrderDate: string | null }, to: string): boolean {
  const after = s.firstOrderDate === null || s.firstOrderDate > to
  return after && s.totals.orders === 0 && zero(s.totals.adSpend) && zero(s.totals.adjustments)
}

export interface PortfolioReading {
  judged: PortfolioStore[]
  /** Stores with sales or spend left out of the sum for having no costs set. */
  excluded: PortfolioStore[]
  /** Stores of the sum left out of the change: no base in the comparison window. */
  newSinceCmp: PortfolioStore[]
  withCosts: boolean
  totals: PnL
  /** The current side of the change: the same stores as the base. */
  like: PnL
  /** The base of the change; null when there is none. */
  cmp: PnL | null
}

/** A window with a comparison at all (verdict.ts: `comparison.none ?? null` is null). */
export const hasComparison = (p: Portfolio) => p.comparison.none === null

/** buildVerdict's totals, likeTotals and comparisonTotals. */
export function readPortfolio(p: Portfolio): PortfolioReading {
  const single = p.stores.length === 1
  const { judged, excluded } = judgedStores(p.stores)
  const totals = sumTotals(judged.map(s => s.totals))
  const hasCmp = hasComparison(p)
  const cmpJudged = judged.filter(s => s.comparison.included)
  const cmp = hasCmp && cmpJudged.length ? sumTotals(cmpJudged.map(s => s.comparison.totals)) : null
  const comparable = !!cmp && (cmp.orders > 0 || cmp.adSpend > 0)
  const idle = single ? [] : judged.filter(s => isIdle(s.totals))
  const newSinceCmp = !single && hasCmp
    ? judged.filter(s => !idle.includes(s)
      && (!s.comparison.included || notSellingYet({ totals: s.comparison.totals, firstOrderDate: s.firstOrderDate }, p.comparison.to)))
    : []
  const like = newSinceCmp.length ? sumTotals(judged.filter(s => !newSinceCmp.includes(s)).map(s => s.totals)) : totals
  return {
    judged,
    excluded: excluded.filter(s => !notSellingYet(s, p.range.to)),
    newSinceCmp,
    withCosts: judged.length > 0 && judged.every(s => s.configured),
    totals, like, cmp: comparable ? cmp : null,
  }
}

/** verdict.ts resultOf: profit with costs, revenue − ads without. */
export const resultOf = (p: PnL, withCosts: boolean) => (withCosts ? p.operatingProfit : p.revenue - p.adSpend)

// ─── ROAS (frontend/lib/views/adChannel.ts) ──────────────────────────────────

export type AdChannel = 'meta' | 'shop' | 'both'

/** Below this share of the ad spend, a second channel is a side cost and the ROAS stays Meta's. */
const MINOR_CHANNEL_SHARE = 0.1

/** adChannelOf: the only channel that spent, or both when each carries ≥ 10% of it. */
export function adChannelOf(t: Pick<PnL, 'metaSpend' | 'shopSpend'>): AdChannel | null {
  const meta = t.metaSpend || 0
  const shop = t.shopSpend || 0
  const total = meta + shop
  if (!(total > 0)) return null
  if (shop <= 0 || shop < total * MINOR_CHANNEL_SHARE) return meta > 0 ? 'meta' : 'shop'
  if (meta <= 0 || meta < total * MINOR_CHANNEL_SHARE) return 'shop'
  return 'both'
}

/** channelRoas: revenue ÷ the spend of that channel. The ROAS the phone shows. */
export function channelRoas(t: Pick<PnL, 'metaSpend' | 'shopSpend' | 'revenue'>): number | null {
  const ch = adChannelOf(t)
  const spend = ch === 'both' ? t.metaSpend + t.shopSpend : ch === 'meta' ? t.metaSpend : ch === 'shop' ? t.shopSpend : 0
  return spend > 0 ? t.revenue / spend : null
}

/** The words under a ROAS, as the phone labels it. */
export const ROAS_SUB: Record<AdChannel, string> = { meta: 'receita ÷ Meta', shop: 'receita ÷ Shopify', both: 'receita ÷ Meta + Shopify' }

// ─── How a change is said (numberBand.ts deltaOf) ────────────────────────────

/** `neutral`: the phone leaves it uncoloured (amounts, counts). */
export interface Delta { text: string; dir: 'up' | 'down' | 'flat' | null; neutral?: boolean }

const PCT_MIN_BASE = 50
const PCT_MAX_CHANGE = 300

const pctChange = (cur: number, prev: number) => (prev <= 0 ? null : ((cur - prev) / prev) * 100)
const dirOf = (d: number) => (Math.abs(d) < 0.005 ? 'flat' : d > 0 ? 'up' : 'down') as Delta['dir']

/**
 * deltaOf 'money_result' (profit): a percentage only from a positive base of
 * $50 or more and within ±300%; else the difference in dollars; across zero,
 * "era $X". `k` is the 50% share: both sides arrive multiplied by it and the
 * percentage is judged on the whole numbers.
 */
export function resultDelta(cur: number | null, prev: number | null, k = 1): Delta | null {
  if (prev === null || cur === null) return null
  const d = cur - prev
  if (cur >= 0 && prev > 0) {
    const ch = pctChange(cur / k, prev / k)
    if (ch !== null && prev / k >= PCT_MIN_BASE && Math.abs(ch) <= PCT_MAX_CHANGE) {
      return { text: `${Math.abs(ch).toFixed(0)}%`, dir: Math.abs(ch) < 0.5 ? 'flat' : ch > 0 ? 'up' : 'down' }
    }
    const dir = dirOf(d)
    return { text: dir === 'flat' ? 'igual' : `${usdAuto(Math.abs(d))} a ${d > 0 ? 'mais' : 'menos'}`, dir }
  }
  return { text: `era ${usdAuto(prev)}`, dir: dirOf(d) }
}

/**
 * deltaOf 'money' / 'count': nothing on both sides is no news; a percentage
 * from a positive base within ±300%; past that, the difference; from a zero or
 * negative base, "era X". Uncoloured, as on the phone.
 */
export function amountDelta(cur: number | null, prev: number | null, money = true): Delta | null {
  if (cur === null || prev === null || (cur === 0 && prev === 0)) return null
  const fmt = (v: number) => (money ? usdAuto(v) : Math.round(v).toLocaleString('en-US'))
  const pct = cur < 0 ? null : pctChange(cur, prev)
  const change = pct !== null && Math.abs(pct) > PCT_MAX_CHANGE ? null : pct
  const d = cur - prev
  if (change === null && pct !== null) {
    return { text: `${fmt(Math.abs(d))} a ${d > 0 ? 'mais' : 'menos'}`, dir: d > 0 ? 'up' : 'down', neutral: true }
  }
  if (change === null) return { text: `era ${fmt(prev)}`, dir: dirOf(d), neutral: true }
  return { text: `${Math.abs(change).toFixed(0)}%`, dir: Math.abs(change) < 0.5 ? 'flat' : change > 0 ? 'up' : 'down', neutral: true }
}

/** The Anúncios tile: no change when both sides are under a dollar. */
export function adSpendDelta(cur: number, prev: number | null): Delta | null {
  if (prev === null) return null
  if (Math.max(Math.abs(cur), Math.abs(prev)) < 1) return null
  return amountDelta(cur, prev)
}

/**
 * deltaOf 'roas': never a percentage of a ratio — "era 2,1×". Only between
 * ROAS measured on the same channel; across channels the phone shows none.
 */
export function roasDelta(cur: Pick<PnL, 'metaSpend' | 'shopSpend' | 'revenue'>, prev: Pick<PnL, 'metaSpend' | 'shopSpend' | 'revenue'> | null): Delta | null {
  if (!prev || adChannelOf(cur) !== adChannelOf(prev)) return null
  const c = channelRoas(cur); const p = channelRoas(prev)
  if (c === null || p === null) return null
  return { text: `era ${p.toFixed(2)}×`, dir: dirOf(c - p) }
}

/**
 * verdict.ts early: a running day that cannot be judged yet — before 04:00 of
 * the day, or with fewer than 5 orders unless the ads already cost more than
 * it sold. The phone keeps the deltas then, uncoloured.
 */
export function isEarly(p: Portfolio, r: PortfolioReading): boolean {
  const T = r.totals
  const running = r.judged.filter(s => s.partial && !s.archived)
  const runningDay = running.length > 0 && p.range.from === p.range.to
  const noSales = T.orders === 0 && T.revenue <= 0
  if (!runningDay || noSales) return false
  const minutes = r.judged.length === 1 ? r.judged[0].minutesCovered : minutesIntoDay(p.anchorTimezone, new Date(p.generatedAt))
  const earlyDay = minutes < 240
  const adsAboveSales = T.adSpend > 0 && T.revenue < T.adSpend
  const lossAlready = !earlyDay && T.orders < 5 && adsAboveSales
  return earlyDay || (T.orders < 5 && !lossAlready)
}

/** Minutes since midnight in a timezone. */
function minutesIntoDay(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  const n = (t: string) => Number(parts.find(x => x.type === t)?.value ?? 0)
  return n('hour') * 60 + n('minute')
}

/**
 * numberBand.ts: in a sum with stores left out of the change, an "era X"
 * compares the like-for-like sum, not the value beside it — the phone drops
 * its arrow and colour. Early in a running day every delta goes uncoloured.
 */
export function asPhoneShows(d: Delta | null, r: PortfolioReading, early: boolean): Delta | null {
  if (!d) return d
  let out = d
  if (r.newSinceCmp.length && d.text.startsWith('era ')) out = { ...out, dir: null }
  if (early) out = { ...out, neutral: true }
  return out
}

/**
 * A store's own profit change as a number, for sentences ("cresceu 20%"): the
 * percentage resultDelta would show, or null where it would show none.
 */
export function readablePct(cur: number, prev: number | null): number | null {
  if (prev === null || cur < 0 || prev < PCT_MIN_BASE) return null
  const ch = pctChange(cur, prev)
  return ch !== null && Math.abs(ch) <= PCT_MAX_CHANGE ? ch : null
}

/** How old the last good sync is, in minutes, for the store furthest behind (null if unknown). */
export function freshestAge(p: Portfolio): { orders: number | null; ads: number | null } {
  // The oldest of the live stores: "pedidos há 10 min" must hold for all of them.
  const oldest = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => typeof x === 'number')
    return v.length ? Math.max(...v) : null
  }
  const live = p.stores.filter(s => !s.archived)
  return { orders: oldest(live.map(s => s.ordersAge)), ads: oldest(live.map(s => s.adsAge)) }
}

/** "agora", "há 12 min", "há 2 h". */
export function agoText(min: number | null): string {
  if (min === null) return '—'
  if (min < 1) return 'agora'
  if (min < 60) return `há ${Math.round(min)} min`
  return `há ${Math.round(min / 60)} h`
}
