import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreRef } from '../../access'
import { selectStores, StoreSelectionError } from '../mobile'
import { planRefresh, REFRESH_DEBOUNCE_MS, syncDisabledReason } from '../refresh'

const ref = (id: string, archived = false): StoreRef => ({
  id, name: id.toUpperCase(), shopName: id, domain: `${id}.myshopify.com`, timezone: 'America/Belem', archived, userId: null,
})
const visible = [ref('mokoo'), ref('epoch'), ref('squishy', true)]

describe('selectStores', () => {
  it('Todas is every active store, never an archived one', () => {
    for (const p of [null, '', 'all']) {
      const r = selectStores(p, visible)
      expect(r.key).toBe('all')
      expect(r.stores.map(s => s.id)).toEqual(['mokoo', 'epoch'])
    }
  })
  it('takes ids in order, deduplicated, archived only when named', () => {
    expect(selectStores('epoch, mokoo,epoch', visible)).toEqual({ key: 'epoch,mokoo', stores: [visible[1], visible[0]] })
    expect(selectStores('squishy', visible).stores[0].archived).toBe(true)
  })
  it('refuses a store the viewer cannot see', () => {
    expect(() => selectStores('mokoo,someone-else', visible)).toThrow(StoreSelectionError)
  })
})

describe('planRefresh', () => {
  const now = new Date('2026-11-17T18:45:00Z')
  const targets = [
    { id: 'mokoo', name: 'MOKOO', timezone: 'America/Belem', hasAds: true },
    { id: 'camp', name: 'CAMP', timezone: 'America/Sao_Paulo', hasAds: false },
    { id: 'hibikura', name: 'Hibikura', timezone: 'Asia/Tokyo', hasAds: true },
  ]
  it('starts both sources per store on its own calendar', () => {
    const plan = planRefresh(targets, new Map(), now)
    expect(plan.launch.map(l => `${l.storeId}:${l.source}:${l.mode}`)).toEqual([
      'mokoo:shopify:refresh', 'mokoo:facebook:quick', 'camp:shopify:refresh', 'hibikura:shopify:refresh', 'hibikura:facebook:quick',
    ])
    const hib = plan.launch.find(l => l.storeId === 'hibikura')!
    expect([hib.dateFrom, hib.dateTo]).toEqual(['2026-11-16', '2026-11-18'])
    expect(plan.skipped).toEqual([{ storeId: 'camp', name: 'CAMP', source: 'facebook', reason: 'sem_conta_de_anuncio', retryInSeconds: null }])
  })
  it('skips a store/source that started in the last two minutes', () => {
    const recent = new Map([['mokoo:shopify', now.getTime() - 30_000], ['hibikura:facebook', now.getTime() - REFRESH_DEBOUNCE_MS - 1]])
    const plan = planRefresh(targets, recent, now)
    expect(plan.launch.some(l => l.storeId === 'mokoo' && l.source === 'shopify')).toBe(false)
    expect(plan.launch.some(l => l.storeId === 'hibikura' && l.source === 'facebook')).toBe(true)
    expect(plan.skipped.find(s => s.storeId === 'mokoo')).toMatchObject({ reason: 'recente', retryInSeconds: 90 })
  })
  it('a lane already running in this server is "em andamento", never a second process', () => {
    const plan = planRefresh(targets, new Map(), now, new Set(['mokoo:facebook']))
    expect(plan.launch.some(l => l.storeId === 'mokoo' && l.source === 'facebook')).toBe(false)
    expect(plan.skipped.find(s => s.storeId === 'mokoo')).toEqual({ storeId: 'mokoo', name: 'MOKOO', source: 'facebook', reason: 'em_andamento', retryInSeconds: null })
  })
})

describe('syncDisabledReason', () => {
  it('names why this server does not run collectors, like lib/sync/jobs syncAllowed()', () => {
    expect(syncDisabledReason({ DATABASE_READ_ONLY: '1', AUTO_SYNC_DISABLED: '1' })).toBe('Sincronização desligada neste servidor (banco somente leitura)')
    expect(syncDisabledReason({ AUTO_SYNC_DISABLED: '1' })).toBe('Sincronização desligada neste servidor')
    expect(syncDisabledReason({})).toBeNull()
    expect(syncDisabledReason({ DATABASE_READ_ONLY: '0', AUTO_SYNC_DISABLED: '' })).toBeNull()
  })
})

// ─── GET /api/mobile/charges ("Resultado da conta" on the phone) ──────────────
// Made-up accounts, stores and people; vendor names only.

type AccountCashView = import('../accountCash').AccountCashView
type ChargesRoute = typeof import('../../../app/api/mobile/charges/route')
type MobileChargesResponse = import('../../../app/m/_lib/charges').MobileChargesResponse

const ACC_A = 'user_testAccountA'
const ACC_B = 'user_testAccountB'
const charges = vi.hoisted(() => ({
  auth: false,
  view: null as unknown,
  calls: [] as { viewer: unknown; storeIds: string[]; range: { from: string; to: string }; now: unknown }[],
}))

const accountRef = (id: string, userId: string | null, timezone = 'America/Sao_Paulo', archived = false): StoreRef => ({
  id, name: id.toUpperCase(), shopName: id, domain: `${id}.myshopify.com`, timezone, archived, userId,
})
const chargesStores = [
  accountRef('loja-a1', ACC_A), accountRef('loja-a2', ACC_A, 'America/Belem'),
  accountRef('loja-b1', ACC_B, 'Asia/Tokyo'), accountRef('loja-velha', ACC_A, 'America/Sao_Paulo', true),
]

const fixtureView = (): AccountCashView => ({
  range: { from: '2026-12-01', to: '2026-12-05' },
  accounts: [{
    userId: ACC_A, name: 'Conta A', stores: [{ id: 'loja-a1', name: 'LOJA-A1' }], excluded: ['LOJA-A2'],
    operatingProfit: 1000, adjustments: 100, cashResult: 900, charges: 150.5, chargeCount: 2, checkCount: 1, checkTotal: 40,
    result: 749.5, coverageFrom: '2026-12-01', coverageNote: null,
    items: [
      { source: 'relay', extId: 'tx-1', date: '2026-12-02', counterparty: 'Higgsfield', category: 'Software e assinaturas', accountKey: 'relay.test', bankLabel: 'Relay · test', cardLast4: '0001', amount: 89, by: 'padrão', ruleKey: null },
      { source: 'relay', extId: 'tx-2', date: '2026-12-03', counterparty: 'LINE Official Account', category: 'Software e assinaturas', accountKey: 'relay.other', bankLabel: 'Relay · other', cardLast4: null, amount: 61.5, by: 'regra', ruleKey: 'line-test' },
    ],
    checks: [{ source: 'relay', extId: 'tx-3', date: '2026-12-04', counterparty: 'Shopify', category: 'Shopify e apps', accountKey: 'relay.test', bankLabel: 'Relay · test', cardLast4: null, amount: 40, ruleKey: null, reason: 'cartão não lido' }],
    out: [{ reason: 'meta', label: 'Meta (já contado no Opero)', count: 3, total: 1200 }],
  }],
  total: { operatingProfit: 1000, adjustments: 100, cashResult: 900, charges: 150.5, chargeCount: 2, checkCount: 1, checkTotal: 40, result: 749.5 },
})

describe('GET /api/mobile/charges', () => {
  let route: ChargesRoute
  beforeAll(async () => {
    vi.resetModules()
    vi.doMock('@/lib/mobileAuth', async () => {
      const m = await vi.importActual<typeof import('../../mobileAuth')>('../../mobileAuth')
      return { ...m, mobileAuthOk: async () => charges.auth }
    })
    vi.doMock('@/lib/access', async () => {
      const m = await vi.importActual<typeof import('../../access')>('../../access')
      return { ...m, listStores: async () => chargesStores }
    })
    vi.doMock('@/lib/views/periodFacts', async () => {
      const { viewerStores } = await vi.importActual<typeof import('../../period')>('../../period')
      return {
        viewerStoresOf: async (list: StoreRef[]) =>
          viewerStores(list.map(s => ({ id: s.id, name: s.name, timezone: s.timezone, archived: s.archived, archivedAt: s.archived ? '2026-11-01T12:00:00.000Z' : null }))),
      }
    })
    vi.doMock('@/lib/views/accountCash', () => ({
      loadAccountCash: async (viewer: unknown, selected: StoreRef[], range: { from: string; to: string }, now: unknown) => {
        charges.calls.push({ viewer, storeIds: selected.map(s => s.id), range, now })
        return charges.view
      },
    }))
    route = await import('../../../app/api/mobile/charges/route')
  })
  beforeEach(() => {
    charges.auth = false
    charges.view = fixtureView()
    charges.calls.length = 0
  })
  const get = async (qs: string) => {
    const res = await route.GET(new Request(`http://localhost:3000/api/mobile/charges?${qs}`))
    const text = await res.text()
    let json: unknown = null
    try { json = JSON.parse(text) } catch { /* plain text */ }
    return { status: res.status, text, json }
  }

  it('answers the plain 404 of every /api/mobile route without mobile auth, and reads nothing', async () => {
    for (const qs of ['store=all&period=today', 'store=loja-a1&period=7d', '']) {
      const r = await get(qs)
      expect(r.status).toBe(404)
      expect(r.text).toBe('Not found')
    }
    expect(charges.calls).toEqual([])
  })

  it('owner Todas: the active stores, as the owner, the echoed request and the view whole', async () => {
    charges.auth = true
    const r = await get('store=all&period=today')
    expect(r.status).toBe(200)
    const body = r.json as MobileChargesResponse
    expect(body.request).toEqual({ store: 'all', period: 'today', from: null, to: null })
    expect(body.view).toEqual(fixtureView())
    expect(typeof body.rangeLabel).toBe('string')
    expect(Number.isNaN(Date.parse(body.generatedAt))).toBe(false)
    expect(charges.calls).toHaveLength(1)
    const call = charges.calls[0]
    expect(call.viewer).toEqual({ kind: 'owner' })
    // archived stores never enter Todas
    expect(call.storeIds).toEqual(['loja-a1', 'loja-a2', 'loja-b1'])
    expect(call.range).toEqual(body.range)
    expect(call.now).toBeInstanceOf(Date)
  })

  it('one store and custom dates: that store only, priced on the asked days', async () => {
    charges.auth = true
    const r = await get('store=loja-b1&period=custom&from=2026-12-05&to=2026-12-01')
    expect(r.status).toBe(200)
    const body = r.json as MobileChargesResponse
    // dates are ordered by the parser (R9), and echoed as understood
    expect(body.request).toEqual({ store: 'loja-b1', period: 'custom', from: '2026-12-01', to: '2026-12-05' })
    expect(body.range).toEqual({ from: '2026-12-01', to: '2026-12-05' })
    expect(charges.calls.map(c => c.storeIds)).toEqual([['loja-b1']])
    expect(charges.calls[0].range).toEqual({ from: '2026-12-01', to: '2026-12-05' })
  })

  it('no view: nothing to draw (tables not set up, no account) is a 200 with view null', async () => {
    charges.auth = true
    charges.view = null
    const r = await get('store=all&period=7d')
    expect(r.status).toBe(200)
    expect((r.json as MobileChargesResponse).view).toBeNull()
  })

  it('an archived store alone is consultation only: no account figure, nothing loaded', async () => {
    charges.auth = true
    const r = await get('store=loja-velha&period=30d')
    expect(r.status).toBe(200)
    expect((r.json as MobileChargesResponse).view).toBeNull()
    expect(charges.calls).toEqual([])
  })

  it('a malformed request is a 400, an unknown store a JSON 404', async () => {
    charges.auth = true
    expect((await get('store=all&period=custom&from=2026-12-01')).status).toBe(400)
    expect((await get('store=all&period=nunca')).status).toBe(400)
    const unknown = await get('store=loja-de-outro&period=today')
    expect(unknown.status).toBe(404)
    expect((unknown.json as { error: string }).error).toBe('Loja não encontrada')
    expect((await get('store=loja-a1,loja-velha&period=today')).status).toBe(400)
    expect(charges.calls).toEqual([])
  })
})

describe('Resultado da conta: the words of the phone card', () => {
  let h: typeof import('../../../app/m/_lib/charges')
  let fm: (v: number) => string
  beforeAll(async () => {
    h = await import('../../../app/m/_lib/charges')
    fm = (await import('../../format')).formatMoney
  })

  it('one account: its name, its own figures, its stores and notes', () => {
    const v = fixtureView()
    expect(h.accountCashLabel(v)).toBe('Resultado da conta Conta A')
    expect(h.accountCashFigures(v)).toBe(v.accounts[0])
    expect(h.formulaLine(h.accountCashFigures(v)))
      .toBe('lucro $1.000 − reembolsos e chargebacks $100 − cobranças da conta $151 (2) = $750')
    expect(h.checksLabel(v.accounts[0])).toBe('1 a conferir ($40,00)')
    expect(h.storesLine({ stores: [{ id: 'x', name: 'Loja X' }, { id: 'y', name: 'Loja Y' }] })).toBe('Loja X + Loja Y')
    expect(h.accountNotes(v)).toEqual(['LOJA-A2 fora (sem custos)'])
    expect(h.chargeMeta(v.accounts[0].items[0])).toBe('Software e assinaturas · Relay · test · cartão 0001')
    expect(h.chargeMeta(v.accounts[0].items[1])).toBe('Software e assinaturas · Relay · other')
  })

  it('several accounts: "Resultado das contas", the total, notes named by account', () => {
    const a = fixtureView().accounts[0]
    const b = { ...a, userId: ACC_B, name: 'Conta B', excluded: [], coverageNote: 'banco lido desde 01/12', result: -20, checkCount: 0, checkTotal: 0 }
    const v: AccountCashView = { ...fixtureView(), accounts: [a, b], total: { ...fixtureView().total, result: 729.5, checkCount: 1 } }
    expect(h.accountCashLabel(v)).toBe('Resultado das contas')
    expect(h.accountCashFigures(v)).toBe(v.total)
    expect(h.accountNotes(v)).toEqual(['LOJA-A2 fora (sem custos)', 'Conta B: banco lido desde 01/12'])
    expect(h.checksLabel(b)).toBeNull()
    expect(h.formulaLine({ operatingProfit: -50, adjustments: 0, charges: 0, chargeCount: 0, result: -50 }))
      .toBe(`lucro ${fm(-50)} − reembolsos e chargebacks $0 − cobranças da conta $0 (0) = ${fm(-50)}`)
  })
})
