/**
 * GET /api/mobile/detail: the phone's detail tabs (campanhas, criativos,
 * produtos, países, clientes), built on lib/data/* — the same modules the
 * desktop pages read — for one store or several.
 *
 * Same request rules as GET /api/mobile, so a tab never shows another window
 * than the headline above it: the same period presets, a custom period needs
 * both dates (a 400, never a silent "today"), the same store selection
 * (lib/views/mobile selectStores) and the same calendar (one store on its own
 * clock, several on the reference date, each read in its own timezone).
 *
 * The request is echoed back (`request`) so the phone drops an answer that no
 * longer matches what is on screen, and a store whose section failed is named
 * in `failedStores` instead of silently counting as zero.
 *
 * Several stores are merged here, never averaged: every ratio is recomputed
 * from summed money, each campaign and ad keeps its own store's break-even,
 * and a store without cost settings never lends a fake margin to a merged row.
 */

import type { StoreRef } from '../access'
import {
  formatRange, isIsoDate, isPeriod,
  type DateRange, type Period,
} from '../engine/dates'
import { getCampaignReport, spentAds, type CampaignReport } from '../data/campaigns'
import { getCreativesReport, type CreativesReport } from '../data/creatives'
import { getProductReport, type ProductReport } from '../data/products'
import {
  getCountryReport, rollUpCountries, META_COUNTRY_CAVEAT, META_COUNTRY_LABEL, SMALL_SAMPLE, TERRITORIES_NOTE,
  type CountryReport, type CountrySharedLeftOut,
} from '../data/countries'
import { getCustomerLtv, getCustomerSplit, LTV_SEGMENTS, type CustomerLtv, type CustomerSplit, type LtvSegment } from '../data/customers'
import {
  ACTION_LABEL, TREND_ARROW_LABEL, actionRank, describeThresholds, DEFAULT_THRESHOLDS,
  type CampaignAction, type ScaleThresholds, type TrendArrow,
} from '../campaignSignal'
import { SIGNAL_LABEL, signalRank, type Signal } from '../creativeSignal'
import { computePnL } from '../engine/pnl'
import { parsePeriod, pricedWindow, rangeBeside, resolve, type ViewerStores } from '../period'
import { viewerStoresOf } from './periodFacts'
import { adChannelOf, type AdChannel } from './adChannel'

// ─── Request ──────────────────────────────────────────────────────────────────

export const DETAIL_SECTIONS = ['campanhas', 'criativos', 'produtos', 'paises', 'clientes'] as const
export type DetailSection = (typeof DETAIL_SECTIONS)[number]

export function isDetailSection(v: unknown): v is DetailSection {
  return typeof v === 'string' && (DETAIL_SECTIONS as readonly string[]).includes(v)
}

/** The query as understood (before the store ids are checked). */
export interface DetailQuery {
  section: DetailSection
  period: Period
  /** Custom dates; null for presets (they are ignored there, as in /api/mobile). */
  from: string | null
  to: string | null
  /** The raw `store` parameter ('all', an id or ids), resolved by selectStores. */
  store: string | null
}

export class DetailQueryError extends Error {
  readonly status = 400
}

/**
 * ?section=&period=&store=&from=&to= → DetailQuery, or a DetailQueryError
 * (400) with a Portuguese message. Pure.
 */
export function parseDetailQuery(sp: URLSearchParams): DetailQuery {
  const section = sp.get('section')
  if (!isDetailSection(section)) throw new DetailQueryError('Seção inválida')
  const period = sp.get('period') ?? 'today'
  if (!isPeriod(period)) throw new DetailQueryError('Período inválido')
  const from = sp.get('from') || null
  const to = sp.get('to') || null
  if ((from && !isIsoDate(from)) || (to && !isIsoDate(to))) throw new DetailQueryError('Data inválida')
  const custom = period === 'custom'
  if (custom && !(from && to)) throw new DetailQueryError('Escolha a data inicial e a final')
  // lib/period parsePeriod (R9, R15): dates are normalised (ordered, at most
  // 366 days ending at the asked end); only dates wholly before 2000 are refused.
  const parsed = custom ? parsePeriod({ periodo: 'custom', de: from, ate: to }) : null
  if (parsed && !parsed.value) throw new DetailQueryError('Escolha datas a partir de 1 jan 2000')
  const v = parsed?.value?.kind === 'dates' ? parsed.value : null
  return { section, period, from: v ? v.from : null, to: v ? v.to : null, store: sp.get('store') }
}

// ─── Response types ───────────────────────────────────────────────────────────

/** The request as answered, so the phone can drop stale answers. `store` is
 *  the same key /api/mobile echoes ('all' or the ids, comma-joined). */
export interface DetailRequestEcho {
  section: DetailSection
  store: string
  period: Period
  from: string | null
  to: string | null
}

export interface DetailStore {
  id: string
  name: string
  timezone: string
  /** Null when the section does not know (customers do not need costs). */
  configured: boolean | null
}

interface DetailBase {
  request: DetailRequestEcho
  generatedAt: string
  /** The window on the anchor clock; each store reads these dates in its own timezone. */
  range: DateRange
  rangeLabel: string
  anchorTimezone: string
  /** The window includes the current day of at least one store. */
  partial: boolean
  /** One archived store (consultation only, R10): the window is the days it
   *  was read (up to its archive day) and no section judges an action. */
  archived?: boolean
  /** Stores whose section loaded. */
  stores: DetailStore[]
  /** Stores whose section could not be loaded: named, never counted as zero. */
  failedStores: { id: string; name: string }[]
}

// Campaigns

export interface MobileCampaign {
  key: string
  storeId: string
  store: string
  campaignId: string | null
  name: string
  status: string | null
  running: boolean
  spend: number
  purchaseValue: number
  purchases: number
  roas: number | null
  cpa: number | null
  /** Meta purchase value × the store's contribution rate − spend (null without
   *  costs or for a shared-account campaign). */
  estimatedProfit: number | null
  margin: number | null
  /** The store's own break-even ROAS for the money window (null without costs). */
  breakEvenRoas: number | null
  /** The one action, judged on the last 7 closed days (decisionWindow). */
  action: CampaignAction | null
  actionLabel: string | null
  reason: string
  notes: string[]
  trend: TrendArrow | null
  trendLabel: string | null
  /** ROAS change vs the previous 7 days, %. */
  trendChange: number | null
  decisionWindow: DateRange
  /** Why its sales may belong to another store (no margin, no action). */
  shared: string | null
  /** Estimated profit per day of the money window (null = no spend or no costs). */
  days: { date: string; spend: number; estimatedProfit: number | null }[]
}

export interface CampaignStoreNote {
  storeId: string
  store: string
  configured: boolean
  /** The store's revenue in the money window (engine). Zero means no sales:
   *  the campaign gauges then say "sem empate → loja sem vendas"
   *  (components/ui/roasReason no_sales), which outranks the cost settings —
   *  without it every row read "nada sobra antes dos anúncios" or
   *  "custos não configurados" under a verdict of "nenhuma venda". */
  revenue: number
  breakEvenRoas: number | null
  decisionBreakEvenRoas: number | null
  /** (Meta purchase value − store revenue) ÷ store revenue, %: how optimistic
   *  Meta's attribution is for this store. Only meaningful when Meta carries
   *  the store's ads (adChannel 'meta'): a store selling through Shop
   *  Campaigns read "o Meta credita 93% menos vendas" when Meta simply was
   *  not the channel that sold. */
  metaVsStoreRevenueGap: number | null
  /** The store's Anúncios Shopify (Shop Campaigns) spend in the money window
   *  (engine): outside this list, which is Meta's campaigns only. 0 when the
   *  engine could not be read. */
  shopSpend: number
  /** The channel the store's ads run on, by the engine's spends
   *  (lib/views/adChannel adChannelOf, the Resumo's rule); null without spend
   *  or when the engine could not be read. */
  adChannel: AdChannel | null
  /** Σ campaign spend − the engine's Meta spend; 0 unless something is off. */
  spendGap: number
  /** Campaigns whose orders land here but whose spend is in another store's books. */
  billedElsewhere: { name: string; billedStoreName: string; spend: number }[]
}

export interface CampaignsDetail extends DetailBase {
  section: 'campanhas'
  /** Money burning first (Cortar), then room to grow (Escalar), Manter,
   *  Observar, no action; bigger spend first within each. Real campaigns
   *  only: the "Anúncios ainda não sincronizados" bucket is in `unsynced`. */
  campaigns: MobileCampaign[]
  /** Campaigns before the phone's cut (the bucket is not one). */
  totalCampaigns: number
  /** Spend of ads the sync has not tied to a campaign yet (lib/data/campaigns'
   *  unsynced row): a bucket, not a campaign, so it has no status, no ROAS
   *  gauge and no place in the count — the desktop lists it as "sem
   *  campanha". Its spend, Meta purchase value, purchases and estimated
   *  profit ARE in `totals`: they are carried here so the tab can say so
   *  (MOKOO · 7 dias: the header's "Receita pelo Meta $7.448 · Lucro
   *  estimado −$1.508" held the bucket's $138 and +$42, the rows added up to
   *  $7.310 and −$1.550, and the note named only its $52,89 of spend). */
  unsynced: {
    spend: number
    /** Ads in the bucket that spent in the window. */
    ads: number
    purchaseValue: number
    purchases: number
    /** Null when no bucket is priced (no costs, or nothing to price). */
    estimatedProfit: number | null
    /** Per store, biggest first; only stores whose bucket spent. */
    stores: { storeId: string; store: string; spend: number; ads: number }[]
  }
  totals: {
    spend: number
    purchaseValue: number
    purchases: number
    roas: number | null
    /** Sum over priced rows; null when no row is priced. */
    estimatedProfit: number | null
    /** Spend of rows not priced (shared accounts, stores without costs). */
    unpricedSpend: number
    /** Σ storeNotes shopSpend: Anúncios Shopify spend, NOT in `spend` (the
     *  list is Meta's). The tab names it so the Meta spend is not read as
     *  every ad dollar (Dumpling 8jcp3a: $474 of Meta beside $5.302). */
    shopSpend: number
    actions: Record<CampaignAction, number>
  }
  /** Each action's rule in plain words, for the legend. */
  rules: Record<CampaignAction, string>
  formula: string
  /** The judged windows (one per calendar: Hibikura's Tokyo week differs). */
  decisionWindows: { range: DateRange; label: string; stores: string[] }[]
  storeNotes: CampaignStoreNote[]
}

// Creatives

export interface MobileCreative {
  key: string
  storeId: string
  store: string
  adId: string
  name: string
  campaignName: string | null
  running: boolean
  thumbnailUrl: string | null
  spend: number
  purchaseValue: number
  purchases: number
  roas: number | null
  cpa: number | null
  /** Link clicks ÷ impressions, %. */
  ctr: number | null
  estimatedProfit: number | null
  /** The store's own break-even ROAS (null without costs). */
  breakEvenRoas: number | null
  signal: Signal | null
  signalLabel: string | null
  reason: string
  /** Null for image ads. playRate counts autoplay: it is not a hook rate. */
  video: { playRate: number | null; retention25: number | null; retention50: number | null; retention75: number | null; retention100: number | null } | null
  /** Exact only for single-day windows; null otherwise (see notes). */
  frequency: number | null
  shared: string | null
  daysWithSpend: number
  lastSpendDay: string | null
}

export interface CreativesDetail extends DetailBase {
  section: 'criativos'
  /** Desligar first, then Escalar, Trocar criativo, OK, no verdict; bigger
   *  spend first within each. */
  creatives: MobileCreative[]
  totalCreatives: number
  totals: {
    spend: number
    purchaseValue: number
    purchases: number
    estimatedProfit: number | null
    verdicts: Record<Signal | 'none', number>
  }
  notes: { hookRate: string; frequency: string | null }
  formula: string
}

// Products

export interface MobileProduct {
  key: string
  title: string
  imageUrl: string | null
  /** Stores that sold it (clone stores share a catalogue). */
  stores: string[]
  units: number
  orders: number
  revenue: number
  revenueShare: number | null
  /** Null when any store that sold it has no cost settings. */
  contribution: number | null
  contributionMargin: number | null
  /** Meta spend the journeys link to its orders: an attribution, not the books. */
  attributedSpend: number
  contributionAfterAttributedSpend: number | null
}

export interface ProductsDetail extends DetailBase {
  section: 'produtos'
  /** Biggest revenue first. */
  products: MobileProduct[]
  totalProducts: number
  totals: { revenue: number; units: number; contribution: number | null; attributedSpend: number }
  attribution: { label: string; note: string }
  unconfiguredStores: string[]
}

// Countries

export interface MobileCountry {
  country: string
  name: string
  orders: number
  revenue: number
  revenueShare: number | null
  /** Null when any store that sold there has no cost settings. */
  contribution: number | null
  contributionMargin: number | null
  contributionPerOrder: number | null
  /** Fewer than SMALL_SAMPLE orders: too few to judge the country. */
  smallSample: boolean
  meta: {
    spend: number; purchases: number; purchaseValue: number
    /** Meta purchases ÷ captureOrders, %; null without such orders. */
    capturePct: number | null
    /** The orders the capture divides by: only those of stores whose Meta
     *  spend Meta split by country in the window (plus the stores a
     *  shared-account campaign's sales landed in, when it is back in the
     *  columns). Below `orders` when the row also holds orders of stores Meta
     *  could not credit by country: Todas read US "1 compra atribuída (3% dos
     *  pedidos reais)" — EPOCH's one purchase against 38 orders, 31 of them
     *  MOKOO's and Dumpling's, whose Meta spend had no country split (EPOCH
     *  alone: 1 of 5, 20%). Only the days Meta's split covers whole count
     *  (getCountryReport captureOrders). */
    captureOrders: number
    /** Meta's purchases on those same days: the capture's numerator, below
     *  `purchases` when days are left out. Optional: an answer cached on the
     *  phone from before the field has none. */
    capturePurchases?: number
  }
  mergedCountries?: number
}

export interface CountriesDetail extends DetailBase {
  section: 'paises'
  /** The countries with orders, biggest revenue first (at most the limit),
   *  then one "outros" row with the rest — the countries where only Meta
   *  spent always go there ("N países só com gasto do Meta"), never into a
   *  row of their own read as "0 pedidos · poucos pedidos para julgar".
   *  Sums to the totals of the stores in the sum (`leftOut` are not). */
  countries: MobileCountry[]
  totals: { orders: number; revenue: number; contribution: number | null }
  meta: { label: string; caveat: string; coveredSpend: number; totalSpend: number; coveragePct: number | null; missingDays: number }
  notes: string[]
  smallSample: number
  /** Stores without cost settings that sold, when every store of the answer
   *  lacks them (Glooty alone): no country shows a contribution. Empty in a
   *  sum with priced stores, which leaves such stores out (`leftOut`). */
  unconfiguredStores: string[]
  /**
   * Stores without cost settings left out of the per-country rows because
   * other stores of the sum have them — the desktop Todas rule (app/countries
   * "Fora da soma por país"). Folded in, Glooty's 6 US orders blanked the
   * contribution of the 951 others ("Estados Unidos · sem custos"), and of
   * México, Suíça and "Outros 62 países", with the reason only in the ⓘ.
   * Only stores with sales or Meta spend in the window; optional: an answer
   * cached on the phone from before the field has none.
   */
  leftOut?: { storeId: string; store: string; orders: number; revenue: number; metaSpend: number }[]
  /** Per store, the shared-account campaigns taken out of its Meta columns
   *  and capture (lib/data/countries sharedLeftOut: CAMP HALLOW's campaigns
   *  on EPOCH's account), with the stores their sales landed in, by name.
   *  A store whose sales stores are all in this sum is not listed: its
   *  campaigns are back in the Meta columns (mergeCountries).
   *  Empty when nothing was left out. Worded on the phone with
   *  components/countries/sharedText sharedLeftOutText, as on the desktop. */
  sharedLeftOut: MobileSharedLeftOut[]
}

export interface MobileSharedLeftOut extends CountrySharedLeftOut {
  storeId: string
  store: string
  /** The stores of salesStoreIds, named (null when the viewer cannot see one). */
  salesStores: { id: string; name: string | null }[]
}

// Customers

export interface CustomersDetail extends DetailBase {
  section: 'clientes'
  split: Omit<CustomerSplit, 'storeId' | 'range' | 'daily'>
  /** Whole collected history, whatever the window (null when it failed). */
  ltv: Omit<CustomerLtv, 'storeId'> | null
  /** With several stores a person who bought in two is two customers. */
  perStoreCustomers: boolean
}

export type MobileDetailResponse = CampaignsDetail | CreativesDetail | ProductsDetail | CountriesDetail | CustomersDetail

// ─── Limits ───────────────────────────────────────────────────────────────────

/** Rows a phone screen can usefully show; the totals still cover every row. */
export const DETAIL_LIMIT: Record<Exclude<DetailSection, 'clientes'>, number> = {
  campanhas: 40, criativos: 30, produtos: 30, paises: 12,
}

/** Stores loaded at once: each report runs several queries on a small pool. */
const STORE_CONCURRENCY = 3

// ─── Pure merging (exported for the tests) ────────────────────────────────────

const round2 = (v: number) => Math.round(v * 100) / 100
const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null)
const pct = (a: number, b: number): number | null => (b > 0 ? (a / b) * 100 : null)
const emptyActions = (): Record<CampaignAction, number> => ({ escalar: 0, manter: 0, cortar: 0, observar: 0 })

// The decision texts (campaign reasons, notes and rules, creative reasons)
// arrive from lib/campaignSignal and lib/creativeSignal already pt-BR, through
// lib/format, so they are shown as they are.
export interface Loaded<T> { store: StoreRef; value: T }

/** A store's two ad spends as the engine counts them (PnL metaSpend, shopSpend). */
export interface StoreSpends { metaSpend: number; shopSpend: number }

export function mergeCampaigns(
  loaded: Loaded<CampaignReport>[], limit = DETAIL_LIMIT.campanhas,
  /** The engine's spends per store (null: unknown, as if no Shopify ads). */
  spendsOf: (storeId: string) => StoreSpends | null = () => null,
): Omit<CampaignsDetail, keyof DetailBase | 'section'> {
  const rows: MobileCampaign[] = []
  const buckets = new Map<string, { storeId: string; store: string; spend: number; ads: number }>()
  // The buckets' money besides spend, all stores together (it is in `totals`).
  const bucketMoney = { purchaseValue: 0, purchases: 0, estimatedProfit: 0, priced: 0 }
  const totals = { spend: 0, purchaseValue: 0, purchases: 0, estimatedProfit: 0, priced: 0, unpricedSpend: 0, actions: emptyActions() }
  const windows = new Map<string, { range: DateRange; stores: string[] }>()
  const storeNotes: CampaignStoreNote[] = []
  let thresholds: ScaleThresholds = DEFAULT_THRESHOLDS
  let formula = ''

  // The judged windows name only stores with campaigns of their own: CAMP
  // HALLOW (its ads run on EPOCH's account) and Glooty with no campaign in the
  // window read as judged. Every store's window is kept apart as a fallback
  // when none has a campaign, so the tab still names the dates.
  const allWindows = new Map<string, { range: DateRange; stores: string[] }>()
  for (const { store, value: r } of loaded) {
    thresholds = r.thresholds
    formula = r.formula
    const wk = `${r.decisionWindow.from}|${r.decisionWindow.to}`
    const any = allWindows.get(wk) ?? { range: r.decisionWindow, stores: [] }
    any.stores.push(store.name)
    allWindows.set(wk, any)
    if (r.campaigns.some(c => !c.unsynced)) {
      const w = windows.get(wk) ?? { range: r.decisionWindow, stores: [] }
      w.stores.push(store.name)
      windows.set(wk, w)
    }
    const spends = spendsOf(store.id)
    storeNotes.push({
      storeId: store.id, store: store.name, configured: r.configured,
      revenue: round2(r.storeRevenue),
      breakEvenRoas: r.breakEvenRoas, decisionBreakEvenRoas: r.decisionBreakEvenRoas,
      metaVsStoreRevenueGap: r.metaVsStoreRevenueGap,
      spendGap: round2(r.reconciliation.gap),
      billedElsewhere: r.billedElsewhere.map(b => ({ name: b.name, billedStoreName: b.billedStoreName, spend: b.spend })),
      shopSpend: round2(spends?.shopSpend ?? 0),
      adChannel: spends ? adChannelOf(spends) : null,
    })
    for (const c of r.campaigns) {
      totals.spend += c.spend
      totals.purchaseValue += c.purchaseValue
      totals.purchases += c.purchases
      if (c.estimatedProfit !== null) { totals.estimatedProfit += c.estimatedProfit; totals.priced++ } else totals.unpricedSpend += c.spend
      if (c.decision.action) totals.actions[c.decision.action]++
      if (c.unsynced) {
        // Not a campaign: its "running" flag means nothing and its ROAS has no
        // campaign behind it. It read "ativa · ROAS 0,00×" (MOKOO, $4,47) and
        // "pausada" for 80% of Glooty's week ($438 of $545). One line per
        // store (a store with two ad accounts has two buckets).
        const b = buckets.get(store.id) ?? { storeId: store.id, store: store.name, spend: 0, ads: 0 }
        b.spend += c.spend
        b.ads += spentAds(c.unsyncedAds).length
        buckets.set(store.id, b)
        bucketMoney.purchaseValue += c.purchaseValue
        bucketMoney.purchases += c.purchases
        if (c.estimatedProfit !== null) { bucketMoney.estimatedProfit += c.estimatedProfit; bucketMoney.priced++ }
        continue
      }
      rows.push({
        key: `${store.id}:${c.campaignId ?? `sem-id:${c.name}`}`,
        storeId: store.id, store: store.name,
        campaignId: c.campaignId, name: c.name, status: c.status, running: c.running,
        spend: c.spend, purchaseValue: c.purchaseValue, purchases: c.purchases, roas: c.roas, cpa: c.cpa,
        estimatedProfit: c.estimatedProfit, margin: c.margin,
        breakEvenRoas: c.shared ? null : r.breakEvenRoas,
        action: c.decision.action,
        actionLabel: c.decision.action ? ACTION_LABEL[c.decision.action] : null,
        reason: c.decision.reason, notes: c.decision.notes,
        trend: c.decision.trend, trendLabel: c.decision.trend ? TREND_ARROW_LABEL[c.decision.trend] : null,
        trendChange: c.decision.trendChange,
        decisionWindow: c.decision.window,
        shared: c.shared?.note ?? null,
        days: c.days.map(d => ({ date: d.date, spend: d.spend, estimatedProfit: d.estimatedProfit })),
      })
    }
  }

  rows.sort((a, b) => actionRank(a.action) - actionRank(b.action) || b.spend - a.spend)
  const unsynced = [...buckets.values()]
    .map(b => ({ ...b, spend: round2(b.spend) }))
    .filter(b => b.spend >= 0.005)
    .sort((a, b) => b.spend - a.spend)
  return {
    campaigns: rows.slice(0, limit),
    totalCampaigns: rows.length,
    unsynced: {
      spend: round2(unsynced.reduce((s, b) => s + b.spend, 0)),
      ads: unsynced.reduce((s, b) => s + b.ads, 0),
      purchaseValue: round2(bucketMoney.purchaseValue),
      purchases: bucketMoney.purchases,
      estimatedProfit: bucketMoney.priced > 0 ? round2(bucketMoney.estimatedProfit) : null,
      stores: unsynced,
    },
    totals: {
      spend: round2(totals.spend), purchaseValue: round2(totals.purchaseValue), purchases: totals.purchases,
      roas: ratio(totals.purchaseValue, totals.spend),
      estimatedProfit: totals.priced > 0 ? round2(totals.estimatedProfit) : null,
      unpricedSpend: round2(totals.unpricedSpend),
      shopSpend: round2(storeNotes.reduce((sum, n) => sum + n.shopSpend, 0)),
      actions: totals.actions,
    },
    rules: describeThresholds(thresholds),
    formula,
    decisionWindows: [...(windows.size ? windows : allWindows).values()].map(w => ({ range: w.range, label: formatRange(w.range), stores: w.stores })),
    storeNotes,
  }
}

export function mergeCreatives(loaded: Loaded<CreativesReport>[], limit = DETAIL_LIMIT.criativos): Omit<CreativesDetail, keyof DetailBase | 'section'> {
  const rows: MobileCreative[] = []
  const verdicts: Record<Signal | 'none', number> = { kill: 0, scale: 0, refresh: 0, ok: 0, none: 0 }
  let spend = 0, pv = 0, purchases = 0, profit = 0, priced = 0
  let notes: CreativesDetail['notes'] = { hookRate: '', frequency: null }
  let formula = ''
  for (const { store, value: r } of loaded) {
    notes = r.notes
    formula = r.formula
    for (const c of r.creatives) {
      verdicts[c.verdict.signal ?? 'none']++
      spend += c.spend; pv += c.purchaseValue; purchases += c.purchases
      if (c.estimatedProfit !== null) { profit += c.estimatedProfit; priced++ }
      rows.push({
        key: `${store.id}:${c.adId}`, storeId: store.id, store: store.name,
        adId: c.adId, name: c.name, campaignName: c.campaignName, running: c.running, thumbnailUrl: c.thumbnailUrl,
        spend: c.spend, purchaseValue: c.purchaseValue, purchases: c.purchases, roas: c.roas, cpa: c.cpa, ctr: c.ctr,
        estimatedProfit: c.estimatedProfit,
        breakEvenRoas: c.shared ? null : r.breakEvenRoas,
        // The verdict's own word ("Manter" / "Abaixo do empate", from the ROAS
        // against the break-even), as the desktop chip: the static
        // SIGNAL_LABEL.ok reads "Sem ação" for both, and the phone said that
        // where the desktop said "Abaixo do empate" for the same ad.
        signal: c.verdict.signal,
        signalLabel: c.verdict.label ?? (c.verdict.signal ? SIGNAL_LABEL[c.verdict.signal] : null),
        reason: c.verdict.reason,
        video: c.video ? {
          playRate: c.video.playRate, retention25: c.video.retention25, retention50: c.video.retention50,
          retention75: c.video.retention75, retention100: c.video.retention100,
        } : null,
        frequency: c.frequency, shared: c.shared?.note ?? null,
        daysWithSpend: c.daysWithSpend, lastSpendDay: c.lastSpendDay,
      })
    }
  }
  rows.sort((a, b) => signalRank(a.signal) - signalRank(b.signal) || b.spend - a.spend)
  return {
    creatives: rows.slice(0, limit),
    totalCreatives: rows.length,
    totals: {
      spend: round2(spend), purchaseValue: round2(pv), purchases,
      estimatedProfit: priced > 0 ? round2(profit) : null, verdicts,
    },
    notes, formula,
  }
}

/** Clone stores sell one catalogue under different product ids: merge by title. */
const titleKey = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ')

export function mergeProducts(loaded: Loaded<ProductReport>[], limit = DETAIL_LIMIT.produtos): Omit<ProductsDetail, keyof DetailBase | 'section'> {
  const by = new Map<string, MobileProduct & { unconfigured: boolean; contrib: number }>()
  let revenue = 0, units = 0, attributed = 0, contribution = 0
  const unconfigured: string[] = []
  let attribution = { label: '', note: '' }
  for (const { store, value: r } of loaded) {
    revenue += r.totals.revenue
    attribution = { label: r.attribution.label, note: r.attribution.note }
    if (!r.configured && r.totals.revenue > 0) unconfigured.push(store.name)
    contribution += r.totals.contribution
    for (const p of r.products) {
      units += p.units
      attributed += p.attributedSpend
      const k = titleKey(p.title)
      const cur = by.get(k) ?? {
        key: k, title: p.title, imageUrl: null, stores: [], units: 0, orders: 0, revenue: 0, revenueShare: null,
        contribution: null, contributionMargin: null, attributedSpend: 0, contributionAfterAttributedSpend: null,
        unconfigured: false, contrib: 0,
      }
      cur.imageUrl ??= p.imageUrl
      if (!cur.stores.includes(store.name)) cur.stores.push(store.name)
      cur.units += p.units
      cur.orders += p.orders
      cur.revenue += p.revenue
      cur.attributedSpend += p.attributedSpend
      cur.contrib += p.contribution
      if (!r.configured) cur.unconfigured = true
      by.set(k, cur)
    }
  }
  const all = [...by.values()].map(({ unconfigured: u, contrib, ...p }): MobileProduct => ({
    ...p,
    revenueShare: pct(p.revenue, revenue),
    contribution: u ? null : contrib,
    contributionMargin: u ? null : pct(contrib, p.revenue),
    contributionAfterAttributedSpend: u ? null : contrib - p.attributedSpend,
  }))
  all.sort((a, b) => b.revenue - a.revenue)
  return {
    products: all.slice(0, limit),
    totalProducts: all.length,
    totals: {
      revenue: round2(revenue), units, attributedSpend: round2(attributed),
      contribution: unconfigured.length ? null : round2(contribution),
    },
    attribution,
    unconfiguredStores: unconfigured,
  }
}

/** Stores without cost settings that sold in the window: their countries show no contribution. */
export const unconfiguredCountriesNote = (stores: string[]) =>
  `${stores.join(', ')} sem custos configurados: nos países onde ${stores.length > 1 ? 'essas lojas venderam' : 'ela vendeu'}, a contribuição não aparece.`

export function mergeCountries(
  all: Loaded<CountryReport>[], limit = DETAIL_LIMIT.paises, nameOf: (storeId: string) => string | null = () => null,
): Omit<CountriesDetail, keyof DetailBase | 'section'> {
  // The verdict rule for sums (lib/views/verdict judgedStores): with priced
  // stores in the sum, a store without costs is left out of the rows — its
  // "contribution" would be its whole revenue — and named (leftOut).
  const mixed = all.some(l => l.value.configured) && all.some(l => !l.value.configured)
  const loaded = mixed ? all.filter(l => l.value.configured) : all
  const leftOut = mixed
    ? all.filter(l => !l.value.configured && (l.value.totals.revenue > 0 || l.value.meta.totalSpend > 0)).map(l => ({
      storeId: l.store.id, store: l.store.name, orders: l.value.totals.orders,
      revenue: round2(l.value.totals.revenue), metaSpend: round2(l.value.meta.totalSpend),
    }))
    : []
  type Acc = {
    country: string; orders: number; revenue: number; variableCosts: number; contribution: number
    metaSpend: number; metaPurchaseValue: number; purchases: number
    /** Orders of the stores in `captured` (the capture's denominator),
     *  only on the days Meta's country split covers whole (getCountryReport
     *  captureOrders). */
    captureOrders: number
    /** Meta's purchases on those same days (the capture's numerator). */
    capturePurchases: number
  }
  const by = new Map<string, Acc>()
  const unconfiguredCountries = new Set<string>()
  let revenue = 0, orders = 0, contribution = 0
  let covered = 0, total = 0, missing = 0
  const unconfigured: string[] = []
  const notes = new Set<string>()
  const sharedLeftOut: MobileSharedLeftOut[] = []
  const accOf = (code: string): Acc => {
    let cur = by.get(code)
    if (!cur) {
      cur = { country: code, orders: 0, revenue: 0, variableCosts: 0, contribution: 0, metaSpend: 0, metaPurchaseValue: 0, purchases: 0, captureOrders: 0, capturePurchases: 0 }
      by.set(code, cur)
    }
    return cur
  }
  // Stores whose orders are in this sum (a store that failed to load is not).
  const inSum = new Set(loaded.map(l => l.store.id))
  // A store's shared-account campaigns (CAMP HALLOW's on EPOCH's account)
  // go back into the Meta columns when every store their sales landed in
  // is part of this sum: those purchases are then orders of the sum, as
  // in the desktop "Todas" (raw computePnL countries) and the summed
  // funnel (lib/data/funnel sumFunnels). Otherwise they stay out, named.
  const backOf = (r: CountryReport) => {
    const lo = r.sharedLeftOut
    return lo && r.sharedMeta && lo.salesStoreIds.length > 0 && lo.salesStoreIds.every(id => inSum.has(id))
      ? { spend: lo.spend, countries: r.sharedMeta, salesStoreIds: lo.salesStoreIds }
      : null
  }
  // The stores whose orders Meta's country purchases can be compared with:
  // those whose Meta spend has a country split in the window, and the stores
  // a shared-account campaign put back in the columns sold in. A store whose
  // Meta spend has no split (MOKOO, 0% covered) adds orders and no purchase:
  // counted, it sank US capture to 3% in Todas while EPOCH's own was 20%.
  const captured = new Set<string>()
  for (const { store, value: r } of loaded) {
    if (r.meta.coveredSpend >= 0.005 || r.rows.some(c => c.meta.purchases > 0)) captured.add(store.id)
    const back = backOf(r)
    if (back) {
      captured.add(store.id)
      for (const id of back.salesStoreIds) captured.add(id)
    }
  }
  for (const { store, value: r } of loaded) {
    const lo = r.sharedLeftOut
    const back = backOf(r)
    if (lo && !back) {
      // Only stores the viewer may see are named or even listed by id: the
      // journey read behind salesStoreIds spans every account, and another
      // account's tenant id must never reach a partner's phone.
      const seen = lo.salesStoreIds.filter(id => nameOf(id) !== null)
      sharedLeftOut.push({
        ...lo, salesStoreIds: seen, storeId: store.id, store: store.name,
        salesStores: seen.map(id => ({ id, name: nameOf(id) })),
      })
    }
    revenue += r.totals.revenue
    orders += r.totals.orders
    contribution += r.totals.contribution
    covered += r.meta.coveredSpend
    total += r.meta.totalSpend
    missing += r.meta.missingDays.length
    if (back) {
      // totalSpend comes from the daily ad rows and coveredSpend from Meta's
      // country split, as getCountryReport took them out. Keyed by country
      // code: a country with only shared spend was dropped from the store's
      // rows (hasCountryActivity) and comes back as its own row.
      total += back.spend
      for (const m of back.countries) {
        const cur = accOf(m.country)
        cur.metaSpend += m.spend
        cur.metaPurchaseValue += m.purchaseValue
        cur.purchases += m.purchases
        cur.capturePurchases += m.purchases
        covered += m.spend
      }
    }
    if (!r.configured && r.totals.revenue > 0) unconfigured.push(store.name)
    // One store's "custos não configurados: a contribuição é a própria
    // receita" is wrong here: this view blanks those countries' contribution
    // instead, and the note showed up in Todas even when that store sold
    // nothing. Replaced by unconfiguredCountriesNote().
    for (const n of r.notes) if (!n.startsWith('Custos não configurados')) notes.add(n)
    for (const c of r.rows) {
      const cur = accOf(c.country)
      cur.orders += c.orders
      // The report's own capture figures count only the days Meta's split
      // covers whole: dividing every purchase by every order of the window
      // read MOKOO's US (Mês passado) at 48% here while the desktop and the
      // Funil said 87% / 86%. Rows built by hand fall back to the whole row.
      if (captured.has(store.id)) {
        cur.captureOrders += c.meta.captureOrders ?? c.orders
        cur.capturePurchases += c.meta.capturePurchases ?? c.meta.purchases
      }
      cur.revenue += c.revenue
      cur.variableCosts += c.variableCosts
      cur.contribution += c.contribution
      cur.metaSpend += c.meta.spend
      cur.metaPurchaseValue += c.meta.purchaseValue
      cur.purchases += c.meta.purchases
      if (!r.configured && c.revenue > 0) unconfiguredCountries.add(c.country)
    }
  }
  // rollUpCountries sums the tail into "outros" and recomputes every ratio
  // from the summed money, exactly as one store's report does. Only countries
  // with orders get a row of their own: a country where only Meta spent read
  // "0 pedidos · 0,0% das vendas · contribuição $0 (—)" under a Shopify lede,
  // with "poucos pedidos para julgar" (EPOCH · Hoje: Índia, $131 of Meta and
  // no order). They go into "outros" ("N países só com gasto do Meta"), as
  // the desktop's Shopify table keeps them out (components/countries/fold).
  const sold = (c: Acc) => c.orders > 0 || Math.abs(c.revenue) >= 0.005 || Math.abs(c.contribution) >= 0.005
  const headLimit = Math.min(Math.max(0, limit), [...by.values()].filter(sold).length)
  const ranked = [...by.values()].sort((a, b) => Number(sold(b)) - Number(sold(a)) || b.revenue - a.revenue || b.metaSpend - a.metaSpend)
  const headCodes = new Set(ranked.slice(0, headLimit).map(c => c.country))
  const tailUnconfigured = [...unconfiguredCountries].some(c => !headCodes.has(c))
  const rolled = [
    ...rollUpCountries(ranked.filter(c => headCodes.has(c.country)), revenue, headLimit),
    ...rollUpCountries(ranked.filter(c => !headCodes.has(c.country)), revenue, 0),
  ]
  // rollUpCountries recomputes capture over every order of the row: it is
  // recomputed here over the orders of `captured` stores only. "outros"
  // takes the countries the head rows do not show.
  const shown = new Set(rolled.filter(r => r.country !== 'outros').map(r => r.country))
  const captureOrdersOf = (code: string) => code === 'outros'
    ? [...by.values()].filter(c => !shown.has(c.country)).reduce((sum, c) => sum + c.captureOrders, 0)
    : by.get(code)?.captureOrders ?? 0
  const capturePurchasesOf = (code: string) => code === 'outros'
    ? [...by.values()].filter(c => !shown.has(c.country)).reduce((sum, c) => sum + c.capturePurchases, 0)
    : by.get(code)?.capturePurchases ?? 0
  const rows = rolled.map((row): MobileCountry => {
    const blind = row.country === 'outros' ? tailUnconfigured : unconfiguredCountries.has(row.country)
    const captureOrders = captureOrdersOf(row.country)
    return {
      country: row.country, name: row.name, orders: row.orders, revenue: row.revenue, revenueShare: row.revenueShare,
      contribution: blind ? null : row.contribution,
      contributionMargin: blind ? null : row.contributionMargin,
      contributionPerOrder: blind ? null : row.contributionPerOrder,
      smallSample: row.smallSample,
      meta: { ...row.meta, capturePct: pct(capturePurchasesOf(row.country), captureOrders), captureOrders, capturePurchases: capturePurchasesOf(row.country) },
      ...(row.mergedCountries ? { mergedCountries: row.mergedCountries } : {}),
    }
  })
  return {
    countries: rows,
    totals: { orders, revenue: round2(revenue), contribution: unconfigured.length ? null : round2(contribution) },
    meta: {
      label: META_COUNTRY_LABEL, caveat: META_COUNTRY_CAVEAT,
      coveredSpend: round2(covered), totalSpend: round2(total), coveragePct: pct(covered, total), missingDays: missing,
    },
    notes: [
      TERRITORIES_NOTE, ...[...notes].filter(n => n !== TERRITORIES_NOTE),
      ...(unconfigured.length ? [unconfiguredCountriesNote(unconfigured)] : []),
    ],
    smallSample: SMALL_SAMPLE,
    unconfiguredStores: unconfigured,
    sharedLeftOut,
    leftOut,
  }
}

export function mergeCustomers(
  splits: Loaded<CustomerSplit>[], ltvs: Loaded<CustomerLtv>[] | null,
): Omit<CustomersDetail, keyof DetailBase | 'section'> {
  const s = {
    historyStart: null as string | null, orders: 0, revenue: 0, newOrders: 0, returningOrders: 0, guestOrders: 0,
    newRevenue: 0, returningRevenue: 0, guestRevenue: 0, customers: 0, newCustomers: 0, returningCustomers: 0,
    repeatOrdersOfNewCustomers: 0,
  }
  for (const { value: c } of splits) {
    if (c.historyStart && (!s.historyStart || c.historyStart < s.historyStart)) s.historyStart = c.historyStart
    s.orders += c.orders; s.revenue += c.revenue
    s.newOrders += c.newOrders; s.returningOrders += c.returningOrders; s.guestOrders += c.guestOrders
    s.newRevenue += c.newRevenue; s.returningRevenue += c.returningRevenue; s.guestRevenue += c.guestRevenue
    s.customers += c.customers; s.newCustomers += c.newCustomers; s.returningCustomers += c.returningCustomers
    s.repeatOrdersOfNewCustomers += c.repeatOrdersOfNewCustomers
  }
  const split = { ...s, repeatOrderPct: pct(s.returningOrders, s.newOrders + s.returningOrders) }

  let ltv: CustomersDetail['ltv'] = null
  if (ltvs && ltvs.length) {
    const acc = { historyStart: null as string | null, customers: 0, orders: 0, revenue: 0, repeatCustomers: 0, guestOrders: 0 }
    const seg = new Map<LtvSegment, { customers: number; orders: number; revenue: number }>()
    for (const { value: l } of ltvs) {
      if (l.historyStart && (!acc.historyStart || l.historyStart < acc.historyStart)) acc.historyStart = l.historyStart
      acc.customers += l.customers; acc.orders += l.orders; acc.revenue += l.revenue
      acc.repeatCustomers += l.repeatCustomers; acc.guestOrders += l.guestOrders
      for (const b of l.buckets) {
        const cur = seg.get(b.segment) ?? { customers: 0, orders: 0, revenue: 0 }
        // The bucket's averages times its count give back its sums.
        cur.customers += b.customers
        cur.orders += (b.avgOrders ?? 0) * b.customers
        cur.revenue += (b.avgLtv ?? 0) * b.customers
        seg.set(b.segment, cur)
      }
    }
    ltv = {
      scope: 'histórico completo',
      historyStart: acc.historyStart,
      customers: acc.customers, orders: acc.orders, revenue: round2(acc.revenue),
      repeatCustomers: acc.repeatCustomers,
      repeatCustomerPct: pct(acc.repeatCustomers, acc.customers),
      avgLtv: ratio(acc.revenue, acc.customers),
      avgOrders: ratio(acc.orders, acc.customers),
      guestOrders: acc.guestOrders,
      buckets: LTV_SEGMENTS.map(segment => {
        const b = seg.get(segment) ?? { customers: 0, orders: 0, revenue: 0 }
        return {
          segment, customers: b.customers, pct: pct(b.customers, acc.customers),
          avgOrders: ratio(b.orders, b.customers), avgLtv: ratio(b.revenue, b.customers), avgOrderValue: ratio(b.revenue, b.orders),
        }
      }),
    }
  }
  return { split, ltv, perStoreCustomers: splits.length > 1 }
}

// ─── Loading ──────────────────────────────────────────────────────────────────

/** Run `fn` per store, at most `limit` at a time; a store that throws or
 *  returns null is reported, never silently dropped. */
export async function perStore<T>(
  stores: readonly StoreRef[], fn: (s: StoreRef) => Promise<T | null>, limit = STORE_CONCURRENCY,
): Promise<{ ok: Loaded<T>[]; failed: StoreRef[] }> {
  const results: ({ value: T } | null)[] = new Array(stores.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < stores.length) {
      const i = next++
      try {
        const value = await fn(stores[i])
        results[i] = value === null ? null : { value }
      } catch (err) {
        console.error('[mobile/detail]', stores[i].id, err)
        results[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, stores.length) }, worker))
  const ok: Loaded<T>[] = []
  const failed: StoreRef[] = []
  stores.forEach((s, i) => {
    const r = results[i]
    if (r) ok.push({ store: s, value: r.value })
    else failed.push(s)
  })
  return { ok, failed }
}

export class DetailFailedError extends Error {}

export interface DetailContext {
  /** Owner's scale threshold (alert settings), the same the push alerts use. */
  thresholds?: Partial<ScaleThresholds>
  /** Every store the viewer may see (id → name), to say where shared sales went. */
  storeNames?: ReadonlyMap<string, string>
  /** Who asks ('owner' or 'partner:<userId>', lib/mobileViewer viewerKey):
   *  part of the in-flight key, so one viewer never joins another's build. */
  viewerKey?: string
  now?: Date
  /** The stores' facts (archive instants, first dates); read when absent. */
  viewerStores?: ViewerStores
}

/**
 * The days a tab prices and names (R10, R19): the headline's resolution with
 * the stores' facts; one store is priced on its member's read days
 * (pricedWindow: an archived store up to its archive day), and an archived
 * store is consultation only (no decision window, no action).
 */
export function detailWindow(
  q: Pick<DetailQuery, 'period' | 'from' | 'to'>, stores: readonly Pick<StoreRef, 'id' | 'archived'>[], vs: ViewerStores, now: Date,
): { range: DateRange; rangeLabel: string; anchorTimezone: string; partial: boolean; consultOnly: boolean } {
  const scope = stores.length === 1 ? { kind: 'store' as const, id: stores[0].id } : { kind: 'all' as const }
  const value = q.period === 'custom' && q.from && q.to
    ? { kind: 'dates' as const, from: q.from, to: q.to }
    : { kind: 'preset' as const, preset: (q.period === 'custom' ? 'today' : q.period) }
  const resolution = resolve({ scope, period: value, split: false }, vs, now)
  const one = scope.kind === 'store' ? stores[0] : null
  const range = one ? pricedWindow(resolution, one.id) : resolution.window
  return {
    range,
    rangeLabel: rangeBeside(range, { window: resolution.window, comparison: resolution.comparison?.range ?? null, clockToday: resolution.clockToday }),
    anchorTimezone: resolution.clockTz,
    partial: resolution.partial,
    consultOnly: !!one?.archived,
  }
}

/**
 * Build one section for `stores` (already resolved by selectStores). Throws
 * DetailFailedError when every store failed.
 */
export async function buildMobileDetail(
  q: DetailQuery & { storeKey: string }, stores: readonly StoreRef[], ctx: DetailContext = {},
): Promise<MobileDetailResponse> {
  const now = ctx.now ?? new Date() // clock-ok: request instant (injectable through ctx.now)
  // The headline's window through the same resolve (lib/period), with the
  // stores' real facts: a tab never prices other dates than the numbers above
  // it, and an archived store is read up to its archive instant (R10: the
  // member's read days, pricedWindow), never the whole window after it.
  const vs = ctx.viewerStores ?? await viewerStoresOf(stores)
  const w = detailWindow(q, stores, vs, now)
  const { range, consultOnly } = w
  const base = (configured: (s: StoreRef) => boolean | null, ok: StoreRef[], failed: StoreRef[]): DetailBase => ({
    request: { section: q.section, store: q.storeKey, period: q.period, from: q.from, to: q.to },
    generatedAt: now.toISOString(),
    range,
    rangeLabel: w.rangeLabel,
    anchorTimezone: w.anchorTimezone,
    partial: w.partial,
    archived: consultOnly,
    stores: ok.map(s => ({ id: s.id, name: s.name, timezone: s.timezone, configured: configured(s) })),
    failedStores: failed.map(s => ({ id: s.id, name: s.name })),
  })
  const guard = (okCount: number) => {
    if (stores.length > 0 && okCount === 0) throw new DetailFailedError('Nenhuma loja respondeu')
  }

  switch (q.section) {
    case 'campanhas': {
      // The engine's spends beside the reports: the campaign list is Meta's,
      // and a store that sells through Shop Campaigns must say so (one query
      // set for every store; a failure only loses that line).
      const [r, pnl] = await Promise.all([
        perStore(stores, s => getCampaignReport(s, range, { thresholds: ctx.thresholds, storeNames: ctx.storeNames, now })),
        computePnL(stores.map(s => s.id), range, {}, now).catch(err => {
          console.error('[mobile/detail] spends', err)
          return null
        }),
      ])
      guard(r.ok.length)
      const cfg = new Map(r.ok.map(l => [l.store.id, l.value.configured]))
      const spendsOf = (id: string): StoreSpends | null => {
        const t = pnl?.get(id)?.totals
        return t ? { metaSpend: t.metaSpend, shopSpend: t.shopSpend } : null
      }
      const merged = mergeCampaigns(r.ok, DETAIL_LIMIT.campanhas, spendsOf)
      return { section: 'campanhas', ...base(s => cfg.get(s.id) ?? null, r.ok.map(l => l.store), r.failed), ...(consultOnly ? withoutDecisions(merged) : merged) }
    }
    case 'criativos': {
      const r = await perStore(stores, s => getCreativesReport(s, range, { storeNames: ctx.storeNames, now }))
      guard(r.ok.length)
      const cfg = new Map(r.ok.map(l => [l.store.id, l.value.configured]))
      return { section: 'criativos', ...base(s => cfg.get(s.id) ?? null, r.ok.map(l => l.store), r.failed), ...mergeCreatives(r.ok) }
    }
    case 'produtos': {
      const r = await perStore(stores, s => getProductReport(s, range))
      guard(r.ok.length)
      const cfg = new Map(r.ok.map(l => [l.store.id, l.value.configured]))
      return { section: 'produtos', ...base(s => cfg.get(s.id) ?? null, r.ok.map(l => l.store), r.failed), ...mergeProducts(r.ok) }
    }
    case 'paises': {
      // Every country per store (250 is the module's cap), merged and cut once.
      const r = await perStore(stores, s => getCountryReport(s, range, { limit: 250 }))
      guard(r.ok.length)
      const cfg = new Map(r.ok.map(l => [l.store.id, l.value.configured]))
      return { section: 'paises', ...base(s => cfg.get(s.id) ?? null, r.ok.map(l => l.store), r.failed), ...mergeCountries(r.ok, DETAIL_LIMIT.paises, id => ctx.storeNames?.get(id) ?? null) }
    }
    case 'clientes': {
      const [splits, ltvs] = await Promise.all([
        perStore(stores, s => getCustomerSplit(s, range)),
        perStore(stores, s => getCustomerLtv(s), 2),
      ])
      guard(splits.ok.length)
      // The lifetime block is context: it is shown only when every store answered.
      const ltvComplete = ltvs.failed.length === 0 ? ltvs.ok : null
      return { section: 'clientes', ...base(() => null, splits.ok.map(l => l.store), splits.failed), ...mergeCustomers(splits.ok, ltvComplete) }
    }
  }
}

/** An archived store's campaigns: what it spent and sold, no action judged
 *  (R10: never given a decision block; the 7 closed days are after its
 *  archive). */
function withoutDecisions<T extends { campaigns: MobileCampaign[]; decisionWindows: unknown[]; totals: { actions: Record<CampaignAction, number> } }>(m: T): T {
  const actions = Object.fromEntries(Object.keys(m.totals.actions).map(k => [k, 0])) as Record<CampaignAction, number>
  return {
    ...m,
    decisionWindows: [],
    totals: { ...m.totals, actions },
    campaigns: m.campaigns.map(c => ({ ...c, action: null, actionLabel: null, reason: '', notes: [], trend: null, trendLabel: null, trendChange: null })),
  }
}

// Identical requests in flight share one computation (a tab reopened while
// its first answer is still being built, two devices at once).
const inflight = new Map<string, Promise<MobileDetailResponse>>()

export function mobileDetailOnce(
  q: DetailQuery & { storeKey: string }, stores: readonly StoreRef[], ctx: DetailContext = {},
): Promise<MobileDetailResponse> {
  // The answer depends on who asks (storeNames names the shared sales and
  // campaigns billed elsewhere; the thresholds judge the campaigns): a
  // partner must never join an owner build of the same store and period.
  const who = JSON.stringify([ctx.viewerKey ?? '', [...(ctx.storeNames ?? new Map<string, string>())].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), ctx.thresholds ?? null])
  const k = `${q.section}|${q.storeKey}|${q.period}|${q.from ?? ''}|${q.to ?? ''}|${who}`
  const hit = inflight.get(k)
  if (hit) return hit
  const p = buildMobileDetail(q, stores, ctx).finally(() => inflight.delete(k))
  inflight.set(k, p)
  return p
}
