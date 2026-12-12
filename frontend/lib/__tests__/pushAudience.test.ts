/**
 * Who hears what (push_subscriptions.viewer_user_id: NULL = the owner, else a
 * partner link's Opero account).
 *
 *  - a store's event (the sale webhook, threshold alerts, scale alerts)
 *    reaches the owner's phones plus the phones of THAT store's account, and
 *    no other account's;
 *  - the owner's test button reaches the owner's phones only;
 *  - the daily summary: the owner's covers every store, each partner account
 *    with a phone gets one of its own stores only, under its own claim;
 *  - /api/push/subscribe binds a phone to the session's viewer (and a
 *    partner's to its link) and only touches or reports the caller's own rows;
 *  - a partner phone is heard only while the link it subscribed under is
 *    live: revoking one link silences that person's phones, not the others'.
 *
 * The database is an in-memory stand-in that evaluates the audience SQL; the
 * push service is web-push mocked to record which endpoint got which payload.
 * All ids, names and endpoints are fake.
 */
import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

process.env.VAPID_PUBLIC_KEY = 'fake-public-key'
process.env.VAPID_PRIVATE_KEY = 'fake-private-key'
process.env.VAPID_SUBJECT = 'mailto:teste@example.com'
process.env.SHOPIFY_CLIENT_SECRET = 'fake-webhook-secret'
const OWNER_TOKEN = 'owner-token-for-push-tests-'.padEnd(48, 'z')
process.env.MOBILE_ACCESS_TOKEN = OWNER_TOKEN

interface Tenant { id: string; shop_name: string; shopify_domain: string; timezone: string; archived: boolean; user_id: string | null }
interface Sub { endpoint: string; p256dh: string; auth: string; viewer: string | null; link: number | null }

const st = vi.hoisted(() => ({
  tenants: [] as Tenant[],
  subs: [] as Sub[],
  sql: [] as { sql: string; params: unknown[] }[],
  sent: [] as { endpoint: string; payload: { title: string; body: string; kind?: string; data?: Record<string, unknown> } }[],
  claims: [] as { kind: string; key: string }[],
  portfolios: [] as string[][],
  jar: new Map<string, string>(),
  links: new Map<string, { id: number; user_id: string; revoked: boolean }>(),
  signals: [] as unknown[],
  deliveries: [] as { key: string; fields: Record<string, unknown> }[],
}))

const TENANTS: Tenant[] = [
  { id: 'loja-a1', shop_name: 'Loja A1', shopify_domain: 'a1.myshopify.com', timezone: 'America/Sao_Paulo', archived: false, user_id: 'user_fake_a' },
  { id: 'loja-b1', shop_name: 'Loja B1', shopify_domain: 'b1.myshopify.com', timezone: 'America/Belem', archived: false, user_id: 'user_fake_b' },
  { id: 'loja-a2', shop_name: 'Loja A2', shopify_domain: 'a2.myshopify.com', timezone: 'America/Sao_Paulo', archived: false, user_id: 'user_fake_a' },
  // A store whose account is its own id (tenants.user_id empty), as lib/access reads it.
  { id: 'user_fake_c', shop_name: 'Loja C', shopify_domain: 'c1.myshopify.com', timezone: 'Asia/Tokyo', archived: false, user_id: null },
]
const accountOf = (t: Tenant) => t.user_id ?? t.id

/** lib/push LIVE_PARTNER_LINK for one row: its link is on file, not
 *  revoked, and of the row's own account. */
function liveLink(s: Sub): boolean {
  if (s.link === null || s.viewer === null) return false
  return [...st.links.values()].some(l => l.id === s.link && !l.revoked && l.user_id === s.viewer)
}

/** The audience part of a push_subscriptions query, evaluated for one row. */
function inAudience(sql: string, params: unknown[], s: Sub): boolean {
  const live = /partner_link_id IN \(SELECT l\.id FROM mobile_partner_links l\s+WHERE l\.revoked_at IS NULL AND l\.user_id = push_subscriptions\.viewer_user_id\)/
  if (/partner_link_id IN/.test(sql) && !live.test(sql)) throw new Error(`unexpected live-link clause: ${sql}`)
  if (/endpoint = \$1 AND viewer_user_id IS NOT DISTINCT FROM \$2/.test(sql)) return s.endpoint === params[0] && s.viewer === params[1]
  if (/endpoint = \$1 AND viewer_user_id = \$2 AND partner_link_id = \$3/.test(sql)) {
    return s.endpoint === params[0] && s.viewer === params[1] && s.link === params[2]
  }
  if (/WHERE endpoint = \$1/.test(sql)) return s.endpoint === params[0]
  if (/WHERE partner_link_id = \$1/.test(sql)) return s.link === params[0]
  if (/viewer_user_id IS NULL OR \(viewer_user_id =\s*\(SELECT COALESCE\(t\.user_id, t\.id\) FROM tenants t WHERE t\.id = \$1\) AND partner_link_id IN/.test(sql)) {
    const t = st.tenants.find(x => x.id === params[0])
    return s.viewer === null || (!!t && s.viewer === accountOf(t) && liveLink(s))
  }
  if (/viewer_user_id IS NULL OR \(viewer_user_id = \$1 AND partner_link_id IN/.test(sql)) return s.viewer === null || (s.viewer === params[0] && liveLink(s))
  if (/viewer_user_id IS NULL OR partner_link_id IN/.test(sql)) return s.viewer === null || liveLink(s)
  if (/viewer_user_id = \$1 AND partner_link_id IN/.test(sql)) return s.viewer === params[0] && liveLink(s)
  if (/viewer_user_id IS NOT NULL AND partner_link_id IN/.test(sql)) return s.viewer !== null && liveLink(s)
  if (/viewer_user_id IS NULL/.test(sql)) return s.viewer === null
  if (/WHERE/.test(sql)) throw new Error(`unexpected push_subscriptions filter: ${sql}`)
  return true
}

vi.mock('@/lib/db', () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    st.sql.push({ sql, params })
    if (/FROM mobile_partner_links\s+WHERE token_hash/.test(sql)) {
      const r = st.links.get(String(params[0]))
      return r ? [r] : []
    }
    if (/UPDATE mobile_partner_links/.test(sql)) return []
    if (/t\.shop_name, t\.shopify_domain, t\.timezone/.test(sql)) {
      return /t\.user_id = \$1/.test(sql) ? st.tenants.filter(t => accountOf(t) === params[0]) : st.tenants
    }
    if (/FROM tenants WHERE lower\(shopify_domain\)/.test(sql)) {
      const t = st.tenants.find(x => x.shopify_domain === String(params[0]).toLowerCase())
      return t ? [{ ...t, client_secret: null, access_token: null }] : []
    }
    if (/INSERT INTO live_orders/.test(sql)) return [{ id: '1' }]
    if (/SELECT DISTINCT viewer_user_id/.test(sql)) {
      const heard = st.subs.filter(s => inAudience(sql, params, s))
      return [...new Set(heard.map(s => s.viewer).filter((v): v is string => v !== null))].sort().map(v => ({ viewer_user_id: v }))
    }
    if (/INSERT INTO push_subscriptions/.test(sql)) {
      const [endpoint, p256dh, auth, , viewer, link] = params as [string, string, string, string | null, string | null, number | null]
      const row = st.subs.find(s => s.endpoint === endpoint)
      const fields = { p256dh, auth, viewer: viewer ?? null, link: link ?? null }
      if (row) Object.assign(row, fields)
      else st.subs.push({ endpoint, ...fields })
      return []
    }
    if (/UPDATE alert_events/.test(sql)) {
      st.deliveries.push({ key: String(params[1]), fields: JSON.parse(String(params[3])) })
      return []
    }
    if (/DELETE FROM push_subscriptions WHERE endpoint = ANY/.test(sql)) return []
    if (/DELETE FROM push_subscriptions/.test(sql)) {
      st.subs = st.subs.filter(s => !inAudience(sql, params, s))
      return []
    }
    if (/UPDATE push_subscriptions/.test(sql)) return []
    if (/FROM push_subscriptions/.test(sql)) {
      const rows = st.subs.filter(s => inAudience(sql, params, s))
      return /COUNT\(\*\)/.test(sql) ? [{ n: rows.length }] : rows.map(r => ({ ...r, viewer_user_id: r.viewer }))
    }
    if (/INSERT INTO alert_events/.test(sql)) {
      st.claims.push({ kind: String(params[0]), key: String(params[1]) })
      return [{ id: String(st.claims.length) }]
    }
    return []
  }),
}))
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: () => {},
    sendNotification: async (sub: { endpoint: string }, body: string) => {
      st.sent.push({ endpoint: sub.endpoint, payload: JSON.parse(body) })
      return {}
    },
  },
}))
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (st.jar.has(name) ? { name, value: st.jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}))
vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: null }) }))

// The engine: every store spent $400 on Meta today and sold nothing (the
// "gasto sem vendas" alert), and sold well over the last 7 days.
vi.mock('@/lib/engine/pnl', async orig => {
  const real = await orig<typeof import('@/lib/engine/pnl')>()
  const pnl = (over: Record<string, number>) => real.sumPnL([{ ...real.sumPnL([]), ...over }])
  return {
    ...real,
    computePnL: async (ids: string[], range: { from: string; to: string }) =>
      new Map(ids.map(id => [id, {
        configured: true,
        totals: range.from === range.to ? pnl({ orders: 0, metaSpend: 400 }) : pnl({ revenue: 10000, orders: 100, cogs: 6000, metaSpend: 3500 }),
      }])),
    computeStorePnL: async () => null,
  }
})
vi.mock('@/lib/scaleSignals', async orig => ({
  ...(await orig<typeof import('@/lib/scaleSignals')>()),
  getCampaignSignals: async (storeId: string) =>
    [{ campaignId: `camp-${storeId}`, name: `Campanha ${storeId}`, verdict: 'scale', status: 'ACTIVE', reasons: ['Margem boa'], spend: 300, orders: 12 }],
}))
// The summary's portfolio: each store's own day, named; the verdict is
// stood in so the test does not need a full portfolio view.
vi.mock('@/lib/views/portfolio', () => ({
  buildPortfolioFor: async (stores: { id: string; name: string }[]) => {
    st.portfolios.push(stores.map(s => s.id))
    const { sumPnL } = await vi.importActual<typeof import('@/lib/engine/pnl')>('@/lib/engine/pnl')
    const t = (i: number) => sumPnL([{ ...sumPnL([]), revenue: 1000 + 100 * i, orders: 10 + i, cogs: 400, metaSpend: 200 }])
    return {
      stores: stores.map((s, i) => ({ id: s.id, name: s.name, configured: true, totals: t(i) })),
      storeIds: stores.map(s => s.id),
      anchorToday: '2026-12-10',
      comparison: { sameTimeOfDay: true },
    }
  },
}))
vi.mock('@/lib/views/verdict', async orig => {
  const real = await orig<typeof import('@/lib/views/verdict')>()
  return {
    ...real,
    verdictInputFromPortfolio: (v: unknown) => v,
    buildVerdict: (v: { stores: { totals: import('@/lib/engine/pnl').PnL }[] }) => {
      const totals = real.sumTotals(v.stores.map(s => s.totals))
      return { totals, comparisonTotals: null, likeTotals: totals }
    },
  }
})
vi.mock('@/lib/sync/webhookOrders', () => ({ upsertOrderFromWebhook: async () => ({ written: true, usdTotal: 49.9 }) }))
vi.mock('@/lib/sync/fx', () => ({ usdRate: async () => 1 }))

const { runAlertChecks, runScaleChecks, sendDailySummary, accountSummaryKey } = await import('@/lib/alerts')
const { webhookDigest } = await import('@/lib/sync/shopifyApi')
const { hashPartnerToken, PARTNER_COOKIE } = await import('@/lib/partnerLinks')
const { forgetPartnerLinkCache } = await import('@/lib/mobileViewer')
const { makeSessionCookie, MOBILE_COOKIE } = await import('@/lib/mobileAuth')
const orders = await import('@/app/api/webhooks/shopify/orders/route')
const subscribe = await import('@/app/api/push/subscribe/route')
const pushTest = await import('@/app/api/push/test/route')

const OWNER_PHONES = ['https://push.example/owner-1', 'https://push.example/owner-2']
const PHONE = { a: 'https://push.example/a-1', b: 'https://push.example/b-1', c: 'https://push.example/c-1' }
/** The live link each fake account's phones subscribed under. */
const LINK: Record<string, number> = { user_fake_a: 1, user_fake_b: 2, user_fake_c: 3 }
const sub = (endpoint: string, viewer: string | null, link: number | null = viewer ? LINK[viewer] ?? null : null): Sub =>
  ({ endpoint, p256dh: 'k', auth: 'a', viewer, link })

const TOKEN_A = crypto.randomBytes(32).toString('base64url')
const TOKEN_A2 = crypto.randomBytes(32).toString('base64url')

beforeEach(() => {
  st.tenants = TENANTS.map(t => ({ ...t }))
  st.subs = [
    sub(OWNER_PHONES[0], null), sub(OWNER_PHONES[1], null),
    sub(PHONE.a, 'user_fake_a'), sub(PHONE.b, 'user_fake_b'), sub(PHONE.c, 'user_fake_c'),
  ]
  st.sql.length = 0
  st.sent.length = 0
  st.claims.length = 0
  st.portfolios.length = 0
  st.deliveries.length = 0
  st.jar.clear()
  st.links.clear()
  st.links.set(hashPartnerToken(TOKEN_A), { id: 1, user_id: 'user_fake_a', revoked: false })
  st.links.set('hash-b', { id: 2, user_id: 'user_fake_b', revoked: false })
  st.links.set('hash-c', { id: 3, user_id: 'user_fake_c', revoked: false })
  // A second person of account A, on a link of their own.
  st.links.set(hashPartnerToken(TOKEN_A2), { id: 4, user_id: 'user_fake_a', revoked: false })
  forgetPartnerLinkCache()
})

/** Endpoints that received a push whose data names this store. */
const reachedFor = (storeId: string) =>
  st.sent.filter(s => s.payload.data?.tenantId === storeId).map(s => s.endpoint).sort()
const expected = (...extra: string[]) => [...OWNER_PHONES, ...extra].sort()

describe('a store event reaches the owner and that store\'s account only', () => {
  async function sale(t: Tenant, orderId: string) {
    const raw = JSON.stringify({
      id: Number(orderId), name: `#${orderId}`, total_price: '49.90', currency: 'USD',
      created_at: '2026-12-10T15:00:00Z', line_items: [{ title: 'Pelúcia', quantity: 1, price: '49.90' }],
    })
    const res = await orders.POST(new Request('http://localhost:3000/api/webhooks/shopify/orders', {
      method: 'POST', body: raw,
      headers: {
        'x-shopify-shop-domain': t.shopify_domain, 'x-shopify-topic': 'orders/create',
        'x-shopify-hmac-sha256': webhookDigest(raw, 'fake-webhook-secret'),
      },
    }))
    expect(res.status).toBe(200)
  }

  it('the sale push (Shopify orders webhook)', async () => {
    await sale(st.tenants[0], '1001') // loja-a1, account A
    await sale(st.tenants[1], '1002') // loja-b1, account B
    await sale(st.tenants[3], '1003') // account = its own id
    expect(reachedFor('loja-a1')).toEqual(expected(PHONE.a))
    expect(reachedFor('loja-b1')).toEqual(expected(PHONE.b))
    expect(reachedFor('user_fake_c')).toEqual(expected(PHONE.c))
    // No partner phone heard another account's sale.
    expect(st.sent.filter(s => s.endpoint === PHONE.a).every(s => s.payload.title.includes('Loja A1'))).toBe(true)
    expect(st.sent.filter(s => s.endpoint === PHONE.b).every(s => !s.payload.title.includes('Loja A'))).toBe(true)
    // findTenant reads the store's account.
    expect(st.sql.find(q => /lower\(shopify_domain\)/.test(q.sql))?.sql).toMatch(/user_id/)
  })

  it('threshold alerts (alerts deliver)', async () => {
    const fired = await runAlertChecks({ force: true })
    expect(fired.map(f => f.storeId).sort()).toEqual(['loja-a1', 'loja-a2', 'loja-b1', 'user_fake_c'])
    expect(reachedFor('loja-a1')).toEqual(expected(PHONE.a))
    expect(reachedFor('loja-a2')).toEqual(expected(PHONE.a))
    expect(reachedFor('loja-b1')).toEqual(expected(PHONE.b))
    expect(reachedFor('user_fake_c')).toEqual(expected(PHONE.c))
    for (const f of fired) expect(f.delivered).toBe(3)
    // Partner A's phone: only its own stores' alerts, never another name.
    const onA = st.sent.filter(s => s.endpoint === PHONE.a)
    expect(onA.map(s => s.payload.data?.tenantId).sort()).toEqual(['loja-a1', 'loja-a2'])
    for (const s of onA) expect(JSON.stringify(s.payload)).not.toMatch(/Loja B|Loja C|loja-b1|user_fake_c/)
  })

  it('scale alerts', async () => {
    const fired = await runScaleChecks({ force: true })
    expect(fired).toHaveLength(4)
    expect(reachedFor('loja-a1')).toEqual(expected(PHONE.a))
    expect(reachedFor('loja-b1')).toEqual(expected(PHONE.b))
    expect(st.sent.filter(s => s.endpoint === PHONE.b).map(s => s.payload.data?.tenantId)).toEqual(['loja-b1'])
  })

  it("the owner's \"Testar agora\" (ownerOnly) and the push test reach the owner's phones only", async () => {
    await runAlertChecks({ force: true, ownerOnly: true })
    await runScaleChecks({ force: true, ownerOnly: true })
    await sendDailySummary({ force: true, ownerOnly: true })
    st.jar.set(MOBILE_COOKIE, makeSessionCookie()!)
    const res = await pushTest.POST(new Request('http://localhost:3000/api/push/test', { method: 'POST' }))
    expect(((await res.json()) as { sent: number }).sent).toBe(2)
    expect(st.sent.length).toBeGreaterThan(0)
    expect([...new Set(st.sent.map(s => s.endpoint))].sort()).toEqual([...OWNER_PHONES].sort())
    // No partner summary was built either.
    expect(st.portfolios).toEqual([['loja-a1', 'loja-b1', 'loja-a2', 'user_fake_c']])
  })

  it("a claim records the account's own phones apart from the total (a partner's sheet shows only those)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T18:00:00Z')) // 15h in Brasília: not quiet hours
    try {
      const fired = await runAlertChecks()
      expect(fired.length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
    const a1 = st.deliveries.find(d => d.key === 'loja-a1')
    expect(a1?.fields).toMatchObject({ delivered: 3, devices: 3, account: { delivered: 1, devices: 1 } })
  })

  it('a store no partner has subscribed to reaches the owner only', async () => {
    st.subs = st.subs.filter(s => s.viewer === null)
    await runAlertChecks({ force: true })
    expect(reachedFor('loja-b1')).toEqual(expected())
  })
})

describe('the daily summary, one per audience', () => {
  it("the owner's covers every store; each partner's covers only its own stores and goes only to its phones", async () => {
    const owner = await sendDailySummary()
    expect(owner.sent).toBe(true)
    expect(owner.delivered).toBe(2)

    const on = (endpoint: string) => st.sent.filter(s => s.endpoint === endpoint)
    // Owner: the all-store summary, claimed under '*'.
    for (const e of OWNER_PHONES) {
      expect(on(e)).toHaveLength(1)
      expect(on(e)[0].payload.body).toMatch(/Loja A1|Loja B1|Loja C/)
    }
    // Partner A: one summary of its own stores, nothing of B or C.
    expect(on(PHONE.a)).toHaveLength(1)
    const a = JSON.stringify(on(PHONE.a)[0].payload)
    expect(a).toMatch(/Loja A2/)
    expect(a).not.toMatch(/Loja B|Loja C|loja-b1|user_fake_c/)
    // Partner B: its single store, nothing of A.
    expect(on(PHONE.b)).toHaveLength(1)
    expect(JSON.stringify(on(PHONE.b)[0].payload)).not.toMatch(/Loja A|loja-a/)
    // The summaries were built over exactly each audience's stores.
    expect(st.portfolios).toEqual([
      ['loja-a1', 'loja-b1', 'loja-a2', 'user_fake_c'],
      ['loja-a1', 'loja-a2'],
      ['loja-b1'],
      ['user_fake_c'],
    ])
    // Each with its own claim, never '*'.
    expect(st.claims.filter(c => c.kind === 'daily_summary').map(c => c.key)).toEqual([
      '*', accountSummaryKey('user_fake_a'), accountSummaryKey('user_fake_b'), accountSummaryKey('user_fake_c'),
    ])
    // The partner's link opens its own "Todas" with its own members.
    expect(on(PHONE.a)[0].payload).toMatchObject({ kind: 'summary' })
  })

  it('a partner account without a phone gets no summary; one with no store releases its claim', async () => {
    st.links.set('hash-empty', { id: 9, user_id: 'user_fake_empty', revoked: false })
    st.subs = [sub(OWNER_PHONES[0], null), sub(PHONE.a, 'user_fake_a'), sub('https://push.example/z-1', 'user_fake_empty', 9)]
    await sendDailySummary()
    expect(st.portfolios).toEqual([['loja-a1', 'loja-b1', 'loja-a2', 'user_fake_c'], ['loja-a1', 'loja-a2']])
    expect(st.sent.map(s => s.endpoint).sort()).toEqual([OWNER_PHONES[0], PHONE.a].sort())
    expect(st.sql.some(q => /DELETE FROM alert_events/.test(q.sql) && q.params[1] === accountSummaryKey('user_fake_empty'))).toBe(true)
  })

  it('partner summaries still go out when the owner has no phone', async () => {
    st.subs = [sub(PHONE.a, 'user_fake_a')]
    const owner = await sendDailySummary()
    expect(owner.sent).toBe(false)
    expect(st.sent.map(s => s.endpoint)).toEqual([PHONE.a])
    expect(st.portfolios).toEqual([['loja-a1', 'loja-a2']])
  })
})

describe('/api/push/subscribe binds a phone to the session', () => {
  const U = 'http://localhost:3000'
  const keys = { p256dh: 'fake-p256dh', auth: 'fake-auth' }
  const send = (method: string, body?: unknown, path = '/api/push/subscribe') => new Request(`${U}${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const asPartner = () => { st.jar.clear(); st.jar.set(PARTNER_COOKIE, TOKEN_A) }
  const asOwner = () => { st.jar.clear(); st.jar.set(MOBILE_COOKIE, makeSessionCookie()!) }
  const NEW = 'https://push.example/new-phone'

  it('a partner link subscribes as its account (never from the body) and counts its own phones', async () => {
    asPartner()
    const res = await subscribe.POST(send('POST', { endpoint: NEW, keys, viewer_user_id: null }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, devices: 2 })
    expect(st.subs.find(s => s.endpoint === NEW)).toMatchObject({ viewer: 'user_fake_a', link: 1 })
  })

  it('the owner subscribes as the owner; a phone re-unlocked as another viewer is re-scoped', async () => {
    asOwner()
    expect((await subscribe.POST(send('POST', { endpoint: PHONE.a, keys }))).status).toBe(200)
    expect(st.subs.find(s => s.endpoint === PHONE.a)?.viewer).toBeNull()
    asPartner()
    await subscribe.POST(send('POST', { endpoint: PHONE.a, keys }))
    expect(st.subs.find(s => s.endpoint === PHONE.a)?.viewer).toBe('user_fake_a')
  })

  it("DELETE and GET ?endpoint= only touch the caller's own rows", async () => {
    asPartner()
    // Someone else's phone: not removed, and not reported as this caller's.
    await subscribe.DELETE(send('DELETE', { endpoint: PHONE.b }))
    expect(st.subs.some(s => s.endpoint === PHONE.b)).toBe(true)
    await subscribe.DELETE(send('DELETE', { endpoint: OWNER_PHONES[0] }))
    expect(st.subs.some(s => s.endpoint === OWNER_PHONES[0])).toBe(true)
    const other = await (await subscribe.GET(send('GET', undefined, `/api/push/subscribe?endpoint=${encodeURIComponent(PHONE.b)}`))).json()
    expect(other).toMatchObject({ devices: 1, known: false })
    const mine = await (await subscribe.GET(send('GET', undefined, `/api/push/subscribe?endpoint=${encodeURIComponent(PHONE.a)}`))).json()
    expect(mine).toMatchObject({ devices: 1, known: true })
    // Its own phone: removed.
    await subscribe.DELETE(send('DELETE', { endpoint: PHONE.a }))
    expect(st.subs.some(s => s.endpoint === PHONE.a)).toBe(false)
  })

  it("the owner counts the owner's own phones (a partner's does not mean the owner can be told), and its own endpoint", async () => {
    asOwner()
    const r = await (await subscribe.GET(send('GET', undefined, `/api/push/subscribe?endpoint=${encodeURIComponent(OWNER_PHONES[0])}`))).json()
    expect(r).toMatchObject({ devices: 2, known: true })
    st.subs = st.subs.filter(s => s.viewer !== null)
    const none = await (await subscribe.GET(send('GET', undefined, '/api/push/subscribe'))).json()
    expect(none).toMatchObject({ devices: 0 })
  })

  it('a phone handed a new link of the same account re-binds its subscription to it', async () => {
    st.jar.clear(); st.jar.set(PARTNER_COOKIE, TOKEN_A2)
    const r = await (await subscribe.GET(send('GET', undefined, `/api/push/subscribe?endpoint=${encodeURIComponent(PHONE.a)}`))).json()
    expect(r).toMatchObject({ known: false })
    await subscribe.POST(send('POST', { endpoint: PHONE.a, keys }))
    expect(st.subs.find(s => s.endpoint === PHONE.a)).toMatchObject({ viewer: 'user_fake_a', link: 4 })
  })

  it('no credential, or a revoked link: the plain 404, nothing written', async () => {
    st.jar.clear()
    const r = await subscribe.POST(send('POST', { endpoint: NEW, keys }))
    expect(r.status).toBe(404)
    st.links.set(hashPartnerToken(TOKEN_A), { id: 1, user_id: 'user_fake_a', revoked: true })
    forgetPartnerLinkCache()
    asPartner()
    expect((await subscribe.POST(send('POST', { endpoint: NEW, keys }))).status).toBe(404)
    expect(st.subs.some(s => s.endpoint === NEW)).toBe(false)
  })

  it('/api/push/test refuses a partner link with the plain 404 and sends nothing', async () => {
    asPartner()
    const r = await pushTest.POST(send('POST', {}, '/api/push/test'))
    expect(r.status).toBe(404)
    expect(await r.text()).toBe('Not found')
    expect(st.sent).toEqual([])
  })
})

describe('revoking a partner link silences its phones', () => {
  const A2_PHONE = 'https://push.example/a-2'
  const revoke = (id: number) => {
    for (const l of st.links.values()) if (l.id === id) l.revoked = true
    forgetPartnerLinkCache()
  }

  it("store events skip the revoked link's phones and keep the other link's of the same account", async () => {
    st.subs.push(sub(A2_PHONE, 'user_fake_a', 4))
    revoke(1)
    await runAlertChecks({ force: true })
    await runScaleChecks({ force: true })
    expect([...new Set(reachedFor('loja-a1'))]).toEqual(expected(A2_PHONE))
    expect(st.sent.some(s => s.endpoint === PHONE.a)).toBe(false)
  })

  it("the account's daily summary no longer goes to it; an account left with no live link gets none", async () => {
    revoke(1)
    await sendDailySummary()
    expect(st.sent.some(s => s.endpoint === PHONE.a)).toBe(false)
    expect(st.portfolios).not.toContainEqual(['loja-a1', 'loja-a2'])
    expect(st.claims.map(c => c.key)).not.toContain(accountSummaryKey('user_fake_a'))
  })

  it('a partner row with no link, or a link of another account, is never sent to', async () => {
    st.subs = [sub(OWNER_PHONES[0], null), sub(PHONE.a, 'user_fake_a', null), sub(PHONE.b, 'user_fake_b', 1)]
    await runAlertChecks({ force: true })
    expect([...new Set(st.sent.map(s => s.endpoint))]).toEqual([OWNER_PHONES[0]])
  })

  it('the revoked phone no longer counts as a device of its account', async () => {
    const { pushDeviceCount } = await import('@/lib/push')
    expect(await pushDeviceCount({ kind: 'partner', userId: 'user_fake_a' })).toBe(1)
    revoke(1)
    expect(await pushDeviceCount({ kind: 'partner', userId: 'user_fake_a' })).toBe(0)
    expect(await pushDeviceCount()).toBe(4) // the owner's two, B's and C's
  })

  it('a partner subscription with no link is refused, never stored', async () => {
    const { savePushSubscription } = await import('@/lib/push')
    await expect(savePushSubscription({ endpoint: 'https://push.example/x', p256dh: 'k', auth: 'a', userAgent: null }, 'user_fake_a'))
      .rejects.toThrow()
    expect(st.subs.some(s => s.endpoint === 'https://push.example/x')).toBe(false)
  })
})

describe('the alerts sheet of a partner', () => {
  it("shows what reached the account's phones, never the owner's devices; old rows say it is not recorded", async () => {
    const { deliveryOf } = await import('@/lib/alerts')
    const p = { delivered: 4, devices: 4, keys: true, account: { delivered: 1, devices: 1 } }
    expect(deliveryOf(p)).toEqual({ state: 'delivered', devices: 4 })
    expect(deliveryOf(p, null, new Date(), 'account')).toEqual({ state: 'delivered', devices: 1 })
    expect(deliveryOf({ delivered: 3, devices: 3, keys: true, account: { delivered: 0, devices: 0 } }, null, new Date(), 'account'))
      .toEqual({ state: 'not_delivered', subscribed: 0, keys: true })
    expect(deliveryOf({ delivered: 4, devices: 4, keys: true }, null, new Date(), 'account')).toEqual({ state: 'unknown' })
    expect(deliveryOf({ delivered: null }, new Date(), new Date(), 'account')).toEqual({ state: 'sending' })
  })

  it('reads its own stores in SQL before the limit, never the all-store summary', async () => {
    const { loadRecentAlerts } = await import('@/lib/alerts')
    await loadRecentAlerts(new Map(), new Date(), { storeIds: ['loja-a1', 'loja-a2'] })
    const q = st.sql.find(x => /FROM alert_events/.test(x.sql))!
    expect(q.sql).toMatch(/tenant_id <> '\*' AND split_part\(tenant_id, ':', 1\) = ANY\(\$1::text\[\]\)[\s\S]*LIMIT 30/)
    expect(q.params).toEqual([['loja-a1', 'loja-a2']])
    st.sql.length = 0
    expect(await loadRecentAlerts(new Map(), new Date(), { storeIds: [] })).toEqual([])
    expect(st.sql).toEqual([])
  })
})

describe('before the migration (no viewer_user_id column)', () => {
  it("every device on file is the owner's; a partner cannot subscribe", async () => {
    const { query } = await import('@/lib/db')
    const real = vi.mocked(query).getMockImplementation()!
    vi.mocked(query).mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/viewer_user_id/.test(sql)) throw Object.assign(new Error('column "viewer_user_id" does not exist'), { code: '42703' })
      return real(sql, params)
    })
    try {
      st.subs = [sub(OWNER_PHONES[0], null)]
      await runAlertChecks({ force: true })
      expect(reachedFor('loja-a1')).toEqual([OWNER_PHONES[0]])
      st.jar.clear(); st.jar.set(PARTNER_COOKIE, TOKEN_A)
      await expect(subscribe.POST(new Request('http://localhost:3000/api/push/subscribe', {
        method: 'POST', body: JSON.stringify({ endpoint: 'https://push.example/p', keys: { p256dh: 'x', auth: 'y' } }),
      }))).rejects.toThrow()
      expect(st.subs.map(s => s.endpoint)).toEqual([OWNER_PHONES[0]])
    } finally {
      vi.mocked(query).mockImplementation(real)
    }
  })

  it('with viewer_user_id but no partner_link_id yet, a store event reaches the owner only', async () => {
    const { query } = await import('@/lib/db')
    const real = vi.mocked(query).getMockImplementation()!
    vi.mocked(query).mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/partner_link_id/.test(sql)) throw Object.assign(new Error('column "partner_link_id" does not exist'), { code: '42703' })
      return real(sql, params)
    })
    try {
      await runAlertChecks({ force: true })
      expect(reachedFor('loja-a1')).toEqual(expected())
      await sendDailySummary()
      expect(st.sent.every(s => OWNER_PHONES.includes(s.endpoint))).toBe(true)
    } finally {
      vi.mocked(query).mockImplementation(real)
    }
  })
})
