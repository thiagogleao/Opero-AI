import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// No database and no network: queries, readings and rates are answered here,
// and every HTTP call goes to the fetch mock below.
vi.mock('../db', () => ({ query: vi.fn(async () => []) }))
vi.mock('../finance/core', () => ({ recordReading: vi.fn(async () => undefined), financeToday: () => '2026-12-10' }))
vi.mock('../sync/fx', () => ({ usdRate: vi.fn(async (cur: string) => ({ USD: 1, HKD: 0.1285, JPY: 0.0066 } as Record<string, number>)[cur] ?? null) }))

import { query } from '../db'
import { recordReading } from '../finance/core'
import { countable } from '../finance/categories'
import { ReaderError, runFinanceReaders, safeError, sumInUsd, type RateFn } from '../finance/readers'
import {
  airwallexError, airwallexInstant, dateWindows, normalizeAirwallexCard, normalizeAirwallexFinancial,
  parseAirwallexBalances, readAirwallex, resetAirwallexSession,
} from '../finance/readers/airwallex'
import { normalizeWiseTx, profileIdOf, readWise, wiseStatementTransactions } from '../finance/readers/wise'
import {
  convertPayouts, paymentsValue, readShopifyPayments, reserveFallback, reserveIsStale, reserveRows,
  resetMintedTokens, resolveAuth, storeDate, type TenantAuth,
} from '../finance/readers/shopifyPayments'

const RATES: Record<string, number> = { USD: 1, HKD: 0.1285, JPY: 0.0066, EUR: 1.05 }
const rate: RateFn = async cur => RATES[cur] ?? null

type Handler = (url: string, init: RequestInit) => { status?: number; body: unknown } | undefined
let handler: Handler
const calls: { url: string; init: RequestInit }[] = []

beforeEach(() => {
  calls.length = 0
  vi.mocked(query).mockClear()
  resetAirwallexSession()
  resetMintedTokens()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    const r = handler(url, init)
    if (!r) return new Response('{"message":"not mocked"}', { status: 599 })
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 })
  }))
  process.env.AIRWALLEX_CLIENT_ID = 'test-client'
  process.env.AIRWALLEX_API_KEY = 'test-key'
  process.env.WISE_TOKEN = 'test-wise'
})
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(recordReading).mockClear() })

// ─── Shared ───────────────────────────────────────────────────────────────────

describe('sumInUsd', () => {
  it('converts each currency and skips zeros', async () => {
    const s = await sumInUsd([{ currency: 'USD', amount: 100 }, { currency: 'hkd', amount: 1000 }, { currency: 'BRL', amount: 0 }], rate)
    expect(s.usd).toBe(228.5)
    expect(s.items.map(i => i.currency)).toEqual(['USD', 'HKD'])
    expect(s.items[1].usd).toBe(128.5)
  })
  it('refuses a non-zero amount with no known rate instead of dropping it', async () => {
    await expect(sumInUsd([{ currency: 'XYZ', amount: 5 }], rate)).rejects.toThrow('sem cotação de XYZ')
  })
})

describe('safeError', () => {
  it('keeps our own messages and hides anything else', () => {
    expect(safeError(new ReaderError('Airwallex recusou este servidor (IP não liberado?)'), 'x')).toBe('Airwallex recusou este servidor (IP não liberado?)')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(safeError(new Error('boom shpat_abc123 Bearer xyz.abc'), 'x')).toBe('falha inesperada na leitura')
    expect(String(spy.mock.calls[0][1])).not.toMatch(/shpat_abc123|xyz\.abc/)
    spy.mockRestore()
  })
})

// ─── Airwallex ────────────────────────────────────────────────────────────────

const awLogin = (url: string) => url.endsWith('/authentication/login') ? { status: 201, body: { token: 'sess', expires_at: new Date(Date.now() + 1800_000).toISOString() } } : undefined

describe('Airwallex balances', () => {
  it('counts available + pending (reserved card holds are spent money)', () => {
    expect(parseAirwallexBalances([{ currency: 'USD', available_amount: 1000.5, pending_amount: 0, reserved_amount: 40, total_amount: 1040.5 }]))
      .toEqual([{ currency: 'USD', amount: 1000.5 }])
  })

  it('adds cash and yield, every currency in USD', async () => {
    handler = url => awLogin(url)
      ?? (url.includes('account_type=cash') ? { body: [{ currency: 'USD', available_amount: 1000.5, pending_amount: 0, reserved_amount: 40 }] } : undefined)
      ?? (url.includes('account_type=yield') ? { body: [{ currency: 'USD', available_amount: 20000, pending_amount: 0 }, { currency: 'HKD', available_amount: 100, pending_amount: 0 }] } : undefined)
    const r = await readAirwallex({ rate })
    expect(r.valueUsd).toBe(21013.35)
    expect(r.detail).toMatchObject({ cash: 1000.5, yield: 20012.85 })
    // keys go in headers only, never in a URL
    expect(calls.every(c => !c.url.includes('test-key'))).toBe(true)
  })

  it('names an IP refusal without echoing the body', async () => {
    handler = url => url.endsWith('/authentication/login') ? { status: 401, body: { code: 'unauthorized', message: 'IP 1.2.3.4 not in whitelist; key test-key' } } : undefined
    await expect(readAirwallex({ rate })).rejects.toThrow('Airwallex recusou este servidor (IP não liberado?)')
    expect(airwallexError(403, {}, 'x').message).toBe('Airwallex recusou este servidor (IP não liberado?)')
    expect(airwallexError(401, { message: 'bad key test-key' }, 'x').message).not.toContain('test-key')
  })
})

describe('Airwallex movements', () => {
  it('normalizes a cleared card purchase as money out, with the MCC', () => {
    const t = normalizeAirwallexCard({
      transaction_id: 'c1', transaction_type: 'CLEARING', status: 'APPROVED', billing_amount: -10.06, billing_currency: 'USD',
      transaction_amount: -53.54, transaction_currency: 'BRL', transaction_date: '2026-11-01T00:08:50.721+0000',
      merchant: { name: 'RESTAURANTE TESTE', category_code: '5812' },
    }, 'airwallex.main')
    expect(t).toMatchObject({ source: 'airwallex_card', extId: 'c1', amount: -10.06, currency: 'USD', mcc: '5812', counterparty: 'RESTAURANTE TESTE', occurredAt: '2026-11-01T00:08:50.721Z', accountKey: 'airwallex.main' })
    expect(t!.description).toContain('53.54 BRL')
  })
  it('skips authorisations (failed or pending) and keeps approved refunds as money in', () => {
    const base = { transaction_id: 'x', billing_amount: -20, billing_currency: 'USD', transaction_date: '2026-11-02T10:00:00.000+0000' }
    expect(normalizeAirwallexCard({ ...base, transaction_type: 'AUTHORIZATION', status: 'FAILED' }, 'airwallex.main')).toBeNull()
    expect(normalizeAirwallexCard({ ...base, transaction_type: 'AUTHORIZATION', status: 'PENDING' }, 'airwallex.main')).toBeNull()
    expect(normalizeAirwallexCard({ ...base, transaction_type: 'AUTHORIZATION', status: 'APPROVED' }, 'airwallex.main')).toBeNull()
    expect(normalizeAirwallexCard({ ...base, transaction_type: 'CLEARING', status: 'FAILED' }, 'airwallex.main')).toBeNull()
    expect(normalizeAirwallexCard({ ...base, billing_amount: 20, transaction_type: 'REFUND', status: 'APPROVED' }, 'airwallex.main')!.amount).toBe(20)
  })
  it('leaves card rows out of the bank movements (they come from issuing) and keeps the rest signed', () => {
    const at = '2026-11-20T10:00:00+0000'
    expect(normalizeAirwallexFinancial({ id: 'f1', transaction_type: 'ISSUING_CAPTURE', source_type: 'CARD_PURCHASE', amount: -5.59, currency: 'USD', status: 'SETTLED', created_at: at }, 'airwallex.main')).toBeNull()
    expect(normalizeAirwallexFinancial({ id: 'f2', transaction_type: 'DEPOSIT', source_type: 'DEPOSIT', amount: 5000, currency: 'HKD', status: 'SETTLED', created_at: at }, 'airwallex.main'))
      .toMatchObject({ source: 'airwallex', amount: 5000, currency: 'HKD', rawCategory: 'DEPOSIT' })
    // a cancelled movement is sent with its status so a stored PENDING row flips and stops counting
    const cancelled = normalizeAirwallexFinancial({ id: 'f3', transaction_type: 'PAYOUT', amount: -800, currency: 'HKD', status: 'CANCELLED', created_at: at }, 'airwallex.main')
    expect(cancelled).toMatchObject({ extId: 'f3', status: 'CANCELLED' })
    expect(countable({ source: cancelled!.source, status: cancelled!.status ?? null, rawCategory: cancelled!.rawCategory ?? null })).toBe(false)
  })
  it('splits long spans in 30-day windows and parses +0000 offsets', () => {
    const w = dateWindows(new Date('2026-09-01T00:00:00Z'), new Date('2026-11-15T00:00:00Z'))
    expect(w.length).toBe(3)
    expect(w[2][1]).toBe('2026-11-15T00:00:00.000Z')
    expect(airwallexInstant('2026-11-01T00:08:50.721+0000')).toBe('2026-11-01T00:08:50.721Z')
    expect(airwallexInstant('lixo')).toBeNull()
  })
})

// ─── Wise ─────────────────────────────────────────────────────────────────────

describe('Wise', () => {
  it('sums standard and savings in USD', async () => {
    handler = url => url.includes('/v4/profiles/123/balances') ? { body: [
      { id: 1, type: 'STANDARD', amount: { value: 1000, currency: 'USD' } },
      { id: 2, type: 'STANDARD', amount: { value: 100, currency: 'EUR' } },
      { id: 3, type: 'SAVINGS', amount: { value: 0, currency: 'GBP' } },
    ] } : undefined
    const r = await readWise({ profileId: 123 }, { rate })
    expect(r.valueUsd).toBe(1105)
    expect((r.detail as { byCurrency: unknown[] }).byCurrency).toHaveLength(2)
    expect(calls[0].init.headers).toMatchObject({ Authorization: 'Bearer test-wise' })
  })
  it('refuses a profile id that is not a number', () => {
    expect(() => profileIdOf({ profileId: '12/../x' })).toThrow('profileId')
    expect(profileIdOf({ profileId: '47' })).toBe('47')
  })
  it('keeps the statement sign and joins the type to the reference', () => {
    const t = normalizeWiseTx({ type: 'DEBIT', date: '2026-12-06T11:50:24.895052Z', amount: { value: -125, currency: 'USD' }, referenceNumber: 'TRANSFER-1', details: { type: 'TRANSFER', description: 'Sent money to Pessoa Teste', recipient: { name: 'Pessoa Teste' } } }, 'wise.business')
    expect(t).toMatchObject({ source: 'wise', extId: 'TRANSFER-1:DEBIT', amount: -125, counterparty: 'Pessoa Teste', rawCategory: 'TRANSFER' })
    expect(normalizeWiseTx({ type: 'DEBIT', date: '2026-12-06T00:00:00Z', amount: { value: 5, currency: 'USD' } }, 'wise.business')!.amount).toBe(-5)
  })
  it('skips the profile whose statement answers 403', async () => {
    handler = url => {
      if (url.includes('/balances')) return { body: [{ id: url.includes('/1/') ? 10 : 20, type: 'STANDARD', amount: { value: 1, currency: 'USD' } }] }
      if (url.includes('/profiles/1/balance-statements/10/')) return { body: { transactions: [{ type: 'CREDIT', date: '2026-12-01T00:00:00Z', amount: { value: 250, currency: 'USD' }, referenceNumber: 'D-1', details: { type: 'DEPOSIT', senderName: 'EMPRESA TESTE' } }] } }
      if (url.includes('/profiles/2/balance-statements/')) return { status: 403, body: {} }
      return undefined
    }
    const list = await wiseStatementTransactions([{ key: 'wise.business', config: { profileId: 1 } }, { key: 'wise.personal', config: { profileId: 2 } }], new Date('2026-11-30T00:00:00Z'), new Date('2026-12-10T00:00:00Z'))
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ accountKey: 'wise.business', amount: 250, counterparty: 'EMPRESA TESTE' })
  })
})

// ─── Shopify Payments ─────────────────────────────────────────────────────────

const NOW = new Date('2026-12-10T22:00:00Z')

describe('Shopify Payments: pure parts', () => {
  it('recomputes the reserve when missing or older than 6 h', () => {
    expect(reserveIsStale(null, NOW)).toBe(true)
    expect(reserveIsStale({ reserve: 10 }, NOW)).toBe(true)
    expect(reserveIsStale({ reserve: 10, reserveAt: '2026-12-10T17:00:00Z' }, NOW)).toBe(false)
    expect(reserveIsStale({ reserve: 10, reserveAt: '2026-12-10T15:59:00Z' }, NOW)).toBe(true)
  })
  it('falls back to a previous reserve only within 24 h', () => {
    expect(reserveFallback({ reserve: 1234.5, reserveAt: '2026-12-10T08:00:00Z' }, NOW)).toEqual({ reserve: 1234.5, reserveAt: '2026-12-10T08:00:00Z' })
    expect(reserveFallback({ reserve: 1234.5, reserveAt: '2026-12-09T20:00:00Z' }, NOW)).toBeNull()
    expect(reserveFallback(undefined, NOW)).toBeNull()
  })
  it('totals the reserve rows only, skipping test rows', () => {
    expect(reserveRows([
      { type: 'RESERVED_FUNDS_WITHDRAWAL', net: { amount: '-100.50', currencyCode: 'USD' } },
      { type: 'RESERVED_FUNDS_REVERSAL', net: { amount: '20.25', currencyCode: 'USD' } },
      { type: 'RESERVED_FUNDS_WITHDRAWAL', test: true, net: { amount: '-999', currencyCode: 'USD' } },
      { type: 'CHARGE', net: { amount: '50', currencyCode: 'USD' } },
    ])).toEqual([{ currency: 'USD', amount: -80.25 }])
  })
  it('counts SCHEDULED and IN_TRANSIT payouts, converts each and dates them in the store timezone', async () => {
    const r = await convertPayouts([
      { id: 'gid://shopify/ShopifyPaymentsPayout/3', issuedAt: '2026-12-11T04:59:59Z', status: 'SCHEDULED', net: { amount: '80', currencyCode: 'USD' } },
      { id: 'gid://shopify/ShopifyPaymentsPayout/2', issuedAt: '2026-12-10T00:00:00Z', status: 'IN_TRANSIT', net: { amount: '10000', currencyCode: 'JPY' } },
      { id: 'gid://shopify/ShopifyPaymentsPayout/1', issuedAt: '2026-12-09T00:00:00Z', status: 'PAID', net: { amount: '500', currencyCode: 'USD' } },
    ], 'America/Sao_Paulo', rate)
    expect(r.scheduled).toBe(80)
    expect(r.inTransit).toBe(66)
    expect(r.payouts[0]).toEqual({ id: '3', status: 'SCHEDULED', date: '2026-12-11', amount: 80 })
    expect(r.payouts[1].date).toBe('2026-12-09') // 00:00 UTC is still the 9th in Brasília
    expect(storeDate('2026-12-10T16:00:00Z', 'Asia/Tokyo')).toBe('2026-12-11')
  })
  it('adds the four parts (a negative balance stays negative)', () => {
    expect(paymentsValue({ balance: -200, reserve: 1500, scheduled: 100, inTransit: 0 })).toBe(1400)
  })
  it('reads app lines from env and refuses a malformed app name', () => {
    const env = { DUMPLING_HZ_SHOPIFY_DOMAIN: 'teste-hz', DUMPLING_HZ_SHOPIFY_CLIENT_ID: 'id', DUMPLING_HZ_SHOPIFY_CLIENT_SECRET: 'sec' } as unknown as NodeJS.ProcessEnv
    const a = resolveAuth({ key: 'relay.shopify.dumplinghz', config: { app: 'DUMPLING_HZ' } }, undefined, env)
    expect(a.domain).toBe('teste-hz.myshopify.com')
    expect(a.token).toBeNull()
    expect(a.mint).not.toBeNull()
    expect(() => resolveAuth({ key: 'k', config: { app: '../x' } }, undefined, env)).toThrow('config.app')
  })
})

const tenant = (over: Partial<TenantAuth> = {}): TenantAuth => ({
  id: 't1', domain: 'loja-teste.myshopify.com', token: 'stored', clientId: null, clientSecret: null, timezone: 'America/Sao_Paulo', ...over,
})

function shopifyHandler(opts: { refuse?: string[]; reservePages?: { type: string; amount: string }[][] } = {}): Handler {
  const pages = opts.reservePages ?? [[{ type: 'RESERVED_FUNDS_WITHDRAWAL', amount: '-1000' }], [{ type: 'RESERVED_FUNDS_REVERSAL', amount: '50' }]]
  return (url, init) => {
    if (url.endsWith('/admin/oauth/access_token')) return { body: { access_token: 'fresh', expires_in: 86399 } }
    if (!url.includes('/graphql.json')) return undefined
    const token = (init.headers as Record<string, string>)['x-shopify-access-token']
    if (opts.refuse?.includes(token)) return { status: 401, body: { errors: '[API] Invalid API key or access token' } }
    const body = JSON.parse(String(init.body)) as { query: string; variables: { after?: string | null } }
    if (body.query.includes('FinancePayments')) {
      return { body: { data: { shop: { ianaTimezone: 'America/Sao_Paulo' }, shopifyPaymentsAccount: {
        balance: [{ amount: '4000', currencyCode: 'USD' }],
        payouts: { nodes: [
          { id: 'gid://shopify/ShopifyPaymentsPayout/9', issuedAt: '2026-12-12T04:59:59Z', status: 'SCHEDULED', net: { amount: '250', currencyCode: 'USD' } },
          { id: 'gid://shopify/ShopifyPaymentsPayout/8', issuedAt: '2026-12-11T00:00:00Z', status: 'PAID', net: { amount: '3000', currencyCode: 'USD' } },
        ] },
      } } } }
    }
    const i = body.variables.after ? Number(body.variables.after) : 0
    return { body: { data: { shopifyPaymentsAccount: { balanceTransactions: {
      pageInfo: { hasNextPage: i + 1 < pages.length, endCursor: String(i + 1) },
      nodes: pages[i].map(n => ({ type: n.type, test: false, net: { amount: n.amount, currencyCode: 'USD' } })),
    } } } } }
  }
}

describe('Shopify Payments: reading', () => {
  it('walks the reserve when stale and sums balance + reserve + payouts on the way', async () => {
    handler = shopifyHandler()
    const r = await readShopifyPayments({ key: 'epoch.shopify.epoch', config: {} }, tenant(), { rate, previous: null, now: NOW })
    expect(r.detail).toMatchObject({ balance: 4000, reserve: 950, scheduled: 250, inTransit: 0, reserveAt: NOW.toISOString() })
    expect(r.valueUsd).toBe(5200)
    expect(calls.filter(c => c.url.includes('graphql')).length).toBe(3) // main + 2 reserve pages
    const reserveCall = JSON.parse(String(calls[1].init.body))
    expect(reserveCall.variables.q).toContain('transaction_type:RESERVED_FUNDS_WITHDRAWAL')
  })

  it('reuses a fresh reserve without walking', async () => {
    handler = shopifyHandler()
    const r = await readShopifyPayments({ key: 'k', config: {} }, tenant(), { rate, previous: { reserve: 1234.5, reserveAt: '2026-12-10T20:00:00Z' }, now: NOW })
    expect(r.detail).toMatchObject({ reserve: 1234.5, reserveAt: '2026-12-10T20:00:00Z' })
    expect(calls.length).toBe(1)
  })

  it('mints a fresh token once when the stored one is refused, without writing it anywhere', async () => {
    handler = shopifyHandler({ refuse: ['stored'] })
    const r = await readShopifyPayments({ key: 'k', config: {} }, tenant({ clientId: 'cid', clientSecret: 'sec' }), { rate, previous: { reserve: 1, reserveAt: '2026-12-10T21:00:00Z' }, now: NOW })
    expect(r.valueUsd).toBe(4251)
    expect(calls.map(c => c.url.split('/').slice(-1)[0])).toEqual(['graphql.json', 'access_token', 'graphql.json'])
    expect(vi.mocked(query)).not.toHaveBeenCalled()
  })

  it('fails with a clear message when refused and the store cannot mint', async () => {
    handler = shopifyHandler({ refuse: ['stored'] })
    await expect(readShopifyPayments({ key: 'k', config: {} }, tenant(), { rate, previous: null, now: NOW })).rejects.toThrow('recusou o token (401)')
  })

  it('reuses a recent reserve when the walk fails, and says so', async () => {
    const h = shopifyHandler()
    handler = (url, init) => String(init.body).includes('FinanceReserve') ? { status: 500, body: {} } : h(url, init)
    const r = await readShopifyPayments({ key: 'k', config: {} }, tenant(), { rate, previous: { reserve: 900, reserveAt: '2026-12-10T10:00:00Z' }, now: NOW })
    expect(r.detail).toMatchObject({ reserve: 900, reserveAt: '2026-12-10T10:00:00Z', reserveError: 'a Shopify respondeu HTTP 500' })
  })
})

// ─── The run ──────────────────────────────────────────────────────────────────

describe('runFinanceReaders', () => {
  it('reads each line on its own: one failure is stored as an error, the other as a value', async () => {
    vi.mocked(query).mockImplementation((async (sql: string) => {
      if (sql.includes('FROM finance_lines')) return [
        { id: 1, key: 'airwallex.main', kind: 'airwallex', tenant_id: null, config: {} },
        { id: 2, key: 'wise.business', kind: 'wise', tenant_id: null, config: { profileId: 5 } },
      ]
      return []
    }) as typeof query)
    handler = url => {
      if (url.endsWith('/authentication/login')) return { status: 403, body: { message: 'forbidden' } }
      if (url.includes('/v4/profiles/5/balances')) return { body: [{ id: 1, type: 'STANDARD', amount: { value: 50, currency: 'USD' } }] }
      return undefined
    }
    const out = await runFinanceReaders()
    expect(out).toEqual([
      { line: 'airwallex.main', ok: false, error: 'Airwallex recusou este servidor (IP não liberado?)' },
      { line: 'wise.business', ok: true },
    ])
    expect(vi.mocked(recordReading)).toHaveBeenCalledWith(1, null, 'auto', { error: 'Airwallex recusou este servidor (IP não liberado?)' })
    expect(vi.mocked(recordReading)).toHaveBeenCalledWith(2, 50, 'auto', { detail: { byCurrency: [{ type: 'STANDARD', currency: 'USD', amount: 50, usd: 50 }] } })
    vi.mocked(query).mockReset()
    vi.mocked(query).mockImplementation((async () => []) as typeof query)
  })
})
