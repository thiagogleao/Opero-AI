/**
 * Every phone route with a PARTNER LINK (cookie opero_p): only the stores of
 * that link's account are read, named or synced; owner-only routes (Finanças,
 * alert settings, push test, /api/desktop, the account result) answer the
 * plain 404 and do nothing. The real credential code runs (lib/mobileAuth,
 * lib/partnerLinks, lib/mobileViewer, lib/access listStores); the database
 * and the heavy builders are stand-ins that record what they were given.
 * All ids are fake.
 */
import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreRef } from '@/lib/access'

const OWNER_TOKEN = 'owner-token-for-scope-tests-'.padEnd(48, 'q')
process.env.MOBILE_ACCESS_TOKEN = OWNER_TOKEN
process.env.DATABASE_READ_ONLY = ''
process.env.AUTO_SYNC_DISABLED = ''

interface TenantRow { id: string; shop_name: string; shopify_domain: string; timezone: string; archived: boolean; user_id: string | null }
const TENANTS: TenantRow[] = [
  { id: 'loja-a1', shop_name: 'Loja A1', shopify_domain: 'a1.myshopify.com', timezone: 'America/Sao_Paulo', archived: false, user_id: 'user_fake_a' },
  { id: 'loja-b1', shop_name: 'Loja B1', shopify_domain: 'b1.myshopify.com', timezone: 'America/Belem', archived: false, user_id: 'user_fake_b' },
  { id: 'loja-a2', shop_name: 'Loja A2', shopify_domain: 'a2.myshopify.com', timezone: 'America/Sao_Paulo', archived: false, user_id: 'user_fake_a' },
  { id: 'loja-a-arq', shop_name: 'Loja A Arquivada', shopify_domain: 'a3.myshopify.com', timezone: 'America/Sao_Paulo', archived: true, user_id: 'user_fake_a' },
  { id: 'loja-b2', shop_name: 'Loja B2', shopify_domain: 'b2.myshopify.com', timezone: 'Asia/Tokyo', archived: false, user_id: 'user_fake_b' },
]
const A_IDS = ['loja-a1', 'loja-a2']
const FOREIGN = ['loja-b1', 'loja-b2']

const ctl = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  links: new Map<string, { id: number; user_id: string; revoked: boolean }>(),
  sql: [] as { sql: string; params: unknown[] }[],
  calls: {} as Record<string, unknown[][]>,
}))
const record = (name: string) => (...args: unknown[]) => { (ctl.calls[name] ??= []).push(args) }
const called = (name: string) => ctl.calls[name] ?? []

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (ctl.jar.has(name) ? { name, value: ctl.jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}))
vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: null }) }))
vi.mock('@/lib/db', () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    ctl.sql.push({ sql, params })
    if (/FROM mobile_partner_links/.test(sql)) {
      const r = ctl.links.get(String(params[0]))
      return r ? [r] : []
    }
    if (/t\.shop_name, t\.shopify_domain, t\.timezone/.test(sql)) {
      // lib/access listStores: the owner every store, a partner its user_id's.
      return /t\.user_id = \$1/.test(sql) ? TENANTS.filter(t => t.user_id === params[0]) : TENANTS
    }
    if (/FROM push_subscriptions WHERE viewer_user_id/.test(sql)) return [{ n: params[0] === 'user_fake_a' ? 2 : 0 }]
    return []
  }),
}))
vi.mock('@/lib/views/periodFacts', async () => {
  const { viewerStores } = await vi.importActual<typeof import('@/lib/period')>('@/lib/period')
  return {
    viewerStoresOf: async (list: StoreRef[]) =>
      viewerStores(list.map(s => ({ id: s.id, name: s.name, timezone: s.timezone, archived: s.archived, archivedAt: s.archived ? '2026-11-01T12:00:00.000Z' : null }))),
  }
})
vi.mock('@/lib/views/mobile', async orig => ({
  ...(await orig<typeof import('@/lib/views/mobile')>()),
  portfolioOnce: async (stores: StoreRef[], ...rest: unknown[]) => {
    record('portfolioOnce')(stores, ...rest)
    return { stores: stores.map(s => ({ id: s.id, name: s.name })) }
  },
}))
vi.mock('@/lib/views/mobileDetail', async orig => ({
  ...(await orig<typeof import('@/lib/views/mobileDetail')>()),
  mobileDetailOnce: async (q: unknown, stores: StoreRef[], ctx: unknown) => {
    record('mobileDetailOnce')(q, stores, ctx)
    return { section: 'campanhas', stores: stores.map(s => ({ id: s.id, name: s.name })) }
  },
}))
vi.mock('@/lib/views/accountCash', async orig => ({
  ...(await orig<typeof import('@/lib/views/accountCash')>()),
  loadAccountCash: async (...args: unknown[]) => { record('loadAccountCash')(...args); return null },
}))
vi.mock('@/components/portfolio/data', () => ({
  loadSharedInWindow: async (stores: StoreRef[], win: unknown) => { record('loadSharedInWindow')(stores, win); return [] },
}))
vi.mock('@/lib/views/refresh', async orig => ({
  ...(await orig<typeof import('@/lib/views/refresh')>()),
  storesWithAds: async (ids: string[]) => new Set(ids),
  recentStarts: async () => new Map(),
  latestStatuses: async () => new Map(),
  runsSince: async (stores: StoreRef[]) => { record('runsSince')(stores); return [] },
}))
vi.mock('@/lib/sync/jobs', () => ({
  syncAllowed: () => true,
  laneBusy: () => false,
  launch: (job: unknown) => { record('launch')(job); return 'started' },
}))
vi.mock('@/lib/alerts', () => ({
  AlertConfigError: class extends Error {},
  getAlertConfig: async () => ({ scaleAlerts: { threshold: 0.1 } }),
  loadRecentAlerts: async (nameOf: ReadonlyMap<string, string>, ...rest: unknown[]) => (record('loadRecentAlerts')(...rest), [
    { kind: 'loss', storeId: 'loja-a1', store: nameOf.get('loja-a1') ?? null, day: '2026-12-10', sentAt: 'x', title: 'Loja A1 no prejuízo', delivery: null },
    { kind: 'loss', storeId: 'loja-b1', store: nameOf.get('loja-b1') ?? null, day: '2026-12-10', sentAt: 'x', title: 'Loja B1 no prejuízo', delivery: null },
    { kind: 'scale', storeId: 'loja-b2', store: nameOf.get('loja-b2') ?? null, day: '2026-12-10', sentAt: 'x', title: 'Loja B2 escalar', delivery: null },
    { kind: 'summary', storeId: null, store: null, day: '2026-12-10', sentAt: 'x', title: 'Resumo: Loja A1, Loja B1', delivery: null },
  ]),
  saveAlertConfig: async (...a: unknown[]) => { record('saveAlertConfig')(...a); return {} },
  runAlertChecks: async (...a: unknown[]) => { record('runAlertChecks')(...a); return [] },
  sendDailySummary: async (...a: unknown[]) => { record('sendDailySummary')(...a); return { sent: 0 } },
}))
vi.mock('@/lib/push', () => ({
  pushKeysConfigured: () => true,
  // The owner's own phones: 9; partner A's phones on a live link: 2.
  pushDeviceCount: async (...a: unknown[]) => {
    record('pushDeviceCount')(...a)
    const aud = a[0] as { kind: string; userId?: string } | undefined
    return aud?.kind === 'partner' ? (aud.userId === 'user_fake_a' ? 2 : 0) : 9
  },
  sendPush: async (...a: unknown[]) => { record('sendPush')(...a); return { sent: 0 } },
}))
vi.mock('@/lib/finance', () => ({
  FinanceInputError: class extends Error {},
  loadFinance: async (...a: unknown[]) => { record('loadFinance')(...a); return {} },
  applyFinanceAction: async (...a: unknown[]) => { record('applyFinanceAction')(...a); return null },
}))
vi.mock('@/lib/finance/transactions', () => ({ monthlyExpenses: async (...a: unknown[]) => { record('monthlyExpenses')(...a); return {} } }))
vi.mock('@/lib/finance/bridge', () => ({ profitBridge: async (...a: unknown[]) => { record('profitBridge')(...a); return {} } }))
vi.mock('@/lib/profitCalc', () => ({
  getProfitSummary: async (...a: unknown[]) => { record('getProfitSummary')(...a); return {} },
  getDailyProfitData: async (...a: unknown[]) => { record('getDailyProfitData')(...a); return [] },
  toProfitSummary: () => ({}),
}))
vi.mock('@/lib/engine/pnl', async orig => ({
  ...(await orig<typeof import('@/lib/engine/pnl')>()),
  computePnL: async (...a: unknown[]) => { record('computePnL')(...a); return {} },
}))

const { hashPartnerToken, PARTNER_COOKIE } = await import('@/lib/partnerLinks')
const { forgetPartnerLinkCache } = await import('@/lib/mobileViewer')
const { makeSessionCookie, MOBILE_COOKIE } = await import('@/lib/mobileAuth')
const home = await import('../route')
const detail = await import('../detail/route')
const shared = await import('../shared/route')
const refresh = await import('../refresh/route')
const charges = await import('../charges/route')
const alerts = await import('../alerts/route')
const finance = await import('../finance/route')
const pushTest = await import('../../push/test/route')
const desktop = await import('../../desktop/route')

const TOKEN_A = crypto.randomBytes(32).toString('base64url')
const TOKEN_EMPTY = crypto.randomBytes(32).toString('base64url')
const TOKEN_REVOKED = crypto.randomBytes(32).toString('base64url')

type Who = 'partner' | 'owner' | 'empty' | 'revoked' | 'nobody'
function as(who: Who) {
  ctl.jar.clear()
  if (who === 'owner') ctl.jar.set(MOBILE_COOKIE, makeSessionCookie()!)
  if (who === 'partner') ctl.jar.set(PARTNER_COOKIE, TOKEN_A)
  if (who === 'empty') ctl.jar.set(PARTNER_COOKIE, TOKEN_EMPTY)
  if (who === 'revoked') ctl.jar.set(PARTNER_COOKIE, TOKEN_REVOKED)
}

beforeEach(() => {
  ctl.links.clear()
  ctl.links.set(hashPartnerToken(TOKEN_A), { id: 1, user_id: 'user_fake_a', revoked: false })
  ctl.links.set(hashPartnerToken(TOKEN_EMPTY), { id: 2, user_id: 'user_fake_empty', revoked: false })
  ctl.links.set(hashPartnerToken(TOKEN_REVOKED), { id: 3, user_id: 'user_fake_a', revoked: true })
  forgetPartnerLinkCache()
  ctl.sql.length = 0
  for (const k of Object.keys(ctl.calls)) delete ctl.calls[k]
  as('nobody')
})

const U = 'http://localhost:3000'
const get = (path: string) => new Request(`${U}${path}`)
const post = (path: string, body: unknown) => new Request(`${U}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
async function read(res: Response) {
  const text = await res.text()
  let json: unknown = null
  try { json = JSON.parse(text) } catch { /* plain text */ }
  return { status: res.status, text, json }
}
const ids = (stores: unknown) => (stores as StoreRef[]).map(s => s.id)
const noForeign = (text: string) => { for (const id of FOREIGN) expect(text).not.toContain(id); expect(text).not.toContain('Loja B') }

describe('GET /api/mobile with a partner link', () => {
  it("Todas is the account's active stores; the pickers list only its stores", async () => {
    as('partner')
    const r = await read(await home.GET(get('/api/mobile?store=all&period=today')))
    expect(r.status).toBe(200)
    expect(ids(called('portfolioOnce')[0][0])).toEqual(A_IDS)
    const body = r.json as { storeOptions: { id: string }[]; archivedStores: { id: string }[] }
    expect(body.storeOptions.map(s => s.id)).toEqual(A_IDS)
    expect(body.archivedStores.map(s => s.id)).toEqual(['loja-a-arq'])
    noForeign(r.text)
  })

  it("another account's store, alone or in a list, is a 404 and reads nothing", async () => {
    as('partner')
    for (const store of ['loja-b1', 'loja-a1,loja-b1']) {
      const r = await read(await home.GET(get(`/api/mobile?store=${store}&period=today`)))
      expect(r.status).toBe(404)
    }
    expect(called('portfolioOnce')).toEqual([])
  })

  it('an account with no active store gets the empty answer, not an error', async () => {
    as('empty')
    const r = await read(await home.GET(get('/api/mobile?period=today')))
    expect(r.status).toBe(200)
    expect((r.json as { storeOptions: unknown[] }).storeOptions).toEqual([])
    expect(ids(called('portfolioOnce')[0][0])).toEqual([])
  })

  it('the owner still sees every store', async () => {
    as('owner')
    const r = await read(await home.GET(get('/api/mobile?store=all&period=today')))
    expect(r.status).toBe(200)
    expect(ids(called('portfolioOnce')[0][0])).toEqual(['loja-a1', 'loja-b1', 'loja-a2', 'loja-b2'])
  })
})

describe('GET /api/mobile/detail with a partner link', () => {
  it("builds over the account's stores, names only them, and keys the build by the viewer", async () => {
    as('partner')
    const r = await read(await detail.GET(get('/api/mobile/detail?section=campanhas&period=7d&store=all')))
    expect(r.status).toBe(200)
    const [, stores, ctx] = called('mobileDetailOnce')[0] as [unknown, StoreRef[], { storeNames: Map<string, string>; viewerKey: string }]
    expect(ids(stores)).toEqual(A_IDS)
    expect([...ctx.storeNames.keys()].sort()).toEqual(['loja-a-arq', 'loja-a1', 'loja-a2'])
    expect(ctx.viewerKey).toBe('partner:user_fake_a')
    noForeign(r.text)
  })

  it("another account's store is a 404", async () => {
    as('partner')
    expect((await detail.GET(get('/api/mobile/detail?section=paises&period=7d&store=loja-b2'))).status).toBe(404)
    expect(called('mobileDetailOnce')).toEqual([])
  })

  it('the owner keys its builds apart from any partner', async () => {
    as('owner')
    await detail.GET(get('/api/mobile/detail?section=campanhas&period=7d&store=loja-a1'))
    const [, , ctx] = called('mobileDetailOnce')[0] as [unknown, unknown, { storeNames: Map<string, string>; viewerKey: string }]
    expect(ctx.viewerKey).toBe('owner')
    expect(ctx.storeNames.has('loja-b1')).toBe(true)
  })
})

describe('GET /api/mobile/shared with a partner link', () => {
  const q = 'from=2026-12-01&to=2026-12-07'
  it("pairs are read among the account's stores only", async () => {
    as('partner')
    const r = await read(await shared.GET(get(`/api/mobile/shared?store=loja-a1&${q}`)))
    expect(r.status).toBe(200)
    expect(ids(called('loadSharedInWindow')[0][0])).toEqual(A_IDS)
  })
  it("another account's store is a 404", async () => {
    as('partner')
    expect((await shared.GET(get(`/api/mobile/shared?store=loja-b1&${q}`))).status).toBe(404)
    expect(called('loadSharedInWindow')).toEqual([])
  })
})

describe('/api/mobile/refresh with a partner link', () => {
  it("Atualizar on Todas syncs the account's stores only", async () => {
    as('partner')
    const r = await read(await refresh.POST(post('/api/mobile/refresh', {})))
    expect(r.status).toBe(200)
    const started = new Set(called('launch').map(([job]) => (job as { tenantId: string }).tenantId))
    expect([...started].sort()).toEqual(A_IDS)
    noForeign(r.text)
  })

  it("another account's store is a 404 and starts nothing", async () => {
    as('partner')
    expect((await refresh.POST(post('/api/mobile/refresh', { stores: ['loja-b1'] }))).status).toBe(404)
    expect((await refresh.POST(post('/api/mobile/refresh?store=loja-a1,loja-b2', {}))).status).toBe(404)
    expect(called('launch')).toEqual([])
  })

  it('the progress read is scoped too', async () => {
    as('partner')
    const ok = await refresh.GET(get('/api/mobile/refresh?store=all&since=2026-12-10T10:00:00.000Z'))
    expect(ok.status).toBe(200)
    expect(ids(called('runsSince')[0][0])).toEqual(A_IDS)
    expect((await refresh.GET(get('/api/mobile/refresh?store=loja-b1&since=2026-12-10T10:00:00.000Z'))).status).toBe(404)
  })
})

describe('GET /api/mobile/alerts with a partner link', () => {
  it("lists only its stores' alerts (never the all-store summary) and counts its own phones", async () => {
    as('partner')
    const r = await read(await alerts.GET(get('/api/mobile/alerts')))
    expect(r.status).toBe(200)
    const body = r.json as { recent: { storeId: string | null }[]; devices: number }
    expect(body.recent.map(x => x.storeId)).toEqual(['loja-a1'])
    expect(body.devices).toBe(2)
    expect(called('pushDeviceCount')).toEqual([[{ kind: 'partner', userId: 'user_fake_a' }]])
    // Its stores are chosen in SQL, before the limit, and counted on its phones.
    expect(called('loadRecentAlerts')).toEqual([[undefined, { storeIds: ['loja-a1', 'loja-a2', 'loja-a-arq'] }]])
    noForeign(r.text)
  })

  it('the owner still gets every row and every device', async () => {
    as('owner')
    const body = (await read(await alerts.GET(get('/api/mobile/alerts')))).json as { recent: unknown[]; devices: number }
    expect(body.recent).toHaveLength(4)
    expect(body.devices).toBe(9)
    // The owner's own phones, not every device on file.
    expect(called('pushDeviceCount')).toEqual([[{ kind: 'owner' }]])
    expect(called('loadRecentAlerts')).toEqual([[undefined, {}]])
  })
})

describe('owner-only routes give a partner link the plain 404 and do nothing', () => {
  const cases: [string, () => Promise<Response>][] = [
    ['charges', () => charges.GET(get('/api/mobile/charges?store=all&period=today'))],
    ['charges (own store)', () => charges.GET(get('/api/mobile/charges?store=loja-a1&period=7d'))],
    ['finance GET', () => finance.GET(get('/api/mobile/finance'))],
    ['finance GET expenses', () => finance.GET(get('/api/mobile/finance?view=expenses&month=2026-11'))],
    ['finance GET bridge', () => finance.GET(get('/api/mobile/finance?view=bridge&from=2026-11-01&to=2026-11-30'))],
    ['finance POST', () => finance.POST(post('/api/mobile/finance', { action: 'setNote', note: 'x' }))],
    ['alerts POST config', () => alerts.POST(post('/api/mobile/alerts', { config: { scaleAlerts: { threshold: 0.5 } } }))],
    ['alerts POST test', () => alerts.POST(post('/api/mobile/alerts', { action: 'test' }))],
    ['alerts POST summary', () => alerts.POST(post('/api/mobile/alerts', { action: 'summary' }))],
    ['push test', () => pushTest.POST(post('/api/push/test', {}))],
    ['desktop tenants', () => desktop.GET(get('/api/desktop?action=tenants'))],
    ['desktop stats', () => desktop.GET(get('/api/desktop?action=stats&tenantId=loja-a1&from=2026-11-01&to=2026-11-30'))],
  ]
  for (const [name, call] of cases) {
    it(name, async () => {
      as('partner')
      const r = await read(await call())
      expect(r.status).toBe(404)
      expect(r.text).toBe('Not found')
      expect(ctl.calls).toEqual({})
      // Nothing but the link lookup and, at most, the store list was read.
      expect(ctl.sql.every(q => /mobile_partner_links|t\.shop_name, t\.shopify_domain/.test(q.sql))).toBe(true)
    })
  }

  it('the owner still reaches them', async () => {
    as('owner')
    expect((await charges.GET(get('/api/mobile/charges?store=all&period=today'))).status).toBe(200)
    expect(called('loadAccountCash')[0][0]).toEqual({ kind: 'owner' })
    expect((await finance.GET(get('/api/mobile/finance'))).status).toBe(200)
  })
})

describe('a revoked link, or no credential, gets the plain 404 everywhere', () => {
  const routes: [string, () => Promise<Response>][] = [
    ['home', () => home.GET(get('/api/mobile?period=today'))],
    ['detail', () => detail.GET(get('/api/mobile/detail?section=campanhas&period=7d'))],
    ['shared', () => shared.GET(get('/api/mobile/shared?store=loja-a1&from=2026-12-01&to=2026-12-07'))],
    ['refresh POST', () => refresh.POST(post('/api/mobile/refresh', {}))],
    ['refresh GET', () => refresh.GET(get('/api/mobile/refresh?since=2026-12-10T10:00:00.000Z'))],
    ['charges', () => charges.GET(get('/api/mobile/charges?period=today'))],
    ['alerts GET', () => alerts.GET(get('/api/mobile/alerts'))],
  ]
  for (const who of ['revoked', 'nobody'] as const) {
    for (const [name, call] of routes) {
      it(`${who}: ${name}`, async () => {
        as(who)
        const r = await read(await call())
        expect(r.status).toBe(404)
        expect(r.text).toBe('Not found')
        expect(ctl.calls).toEqual({})
      })
    }
  }
})

describe("a partner's store list", () => {
  it('leaves out tenants rows with no shop (Clerk placeholders), as the owner list does', async () => {
    as('partner')
    await home.GET(get('/api/mobile'))
    const q = ctl.sql.find(x => /t\.shop_name, t\.shopify_domain, t\.timezone/.test(x.sql) && /t\.user_id = \$1/.test(x.sql))!
    expect(q.sql).toMatch(/t\.shopify_domain IS NOT NULL/)
  })
})
