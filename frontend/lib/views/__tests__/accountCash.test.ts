import { beforeEach, describe, expect, it, vi } from 'vitest'

// No database: the charge tables, the bank rows, the store list and the engine
// are answered here. Accounts, people and ids are made up.
const WEAR = 'user_w', EPOCH = 'user_e', HIBI = 'user_h', SM = 'user_s'

const state = {
  missingTables: false, emptySeed: false, unseeded: [] as string[], archived: [] as string[],
  coverage: [] as { account_key: string; first_day: string }[],
  reads: [] as { key: string; at: string; day: string; label: string }[],
  sqls: [] as string[],
}

vi.mock('../../db', () => ({
  pool: {},
  query: vi.fn(async (sql: string) => {
    state.sqls.push(sql)
    if (state.emptySeed && /FROM (opero_accounts|account_bank_keys|finance_cards|account_charge_rules)/.test(sql)) return []
    if (state.missingTables && /opero_accounts|account_bank_keys|finance_cards|account_charge_rules/.test(sql)) {
      throw Object.assign(new Error('relation "opero_accounts" does not exist'), { code: '42P01' })
    }
    if (sql.includes('FROM opero_accounts')) return [
      { user_id: SM, name: 'Conta S', position: 4 }, { user_id: WEAR, name: 'Conta W', position: 1 },
      { user_id: EPOCH, name: 'Conta E', position: 2 }, { user_id: HIBI, name: 'Conta H', position: 3 },
    ].filter(a => !state.unseeded.includes(a.user_id))
    if (sql.includes('FROM finance_readings')) return state.reads
    if (sql.includes('FROM account_bank_keys')) return [
      { account_key: 'relay.checking', user_id: WEAR }, { account_key: 'epoch.revolut', user_id: EPOCH },
      { account_key: 'relay.george', user_id: HIBI },
    ]
    if (sql.includes('FROM finance_cards')) return []
    if (sql.includes('FROM account_charge_rules')) return [
      { id: 1, key: 'line', action: 'include', user_id: HIBI, ext_id: null, account_key: 'relay.checking', card_id: null, match: 'line official account', amount_usd: null, occurred_on: null, category: 'Software e assinaturas', note: '' },
    ]
    if (sql.includes('min((occurred_at')) return state.coverage
    if (sql.includes('FROM finance_transactions')) return [
      tx('relay', 'a1', 'relay.checking', '2026-12-05', -150, 'Klaviyo', 'expense'),
      tx('relay', 'a2', 'relay.checking', '2026-12-04', -34.92, 'LINE OFFICIAL ACCOUNT', 'expense'),
      tx('relay', 'a3', 'relay.checking', '2026-12-04', -900, 'FACEBK *X', 'ads'),
      tx('revolut', 'b1', 'epoch.revolut', '2026-12-03', -29, 'Chargeflow', null),
      tx('relay', 'c1', 'relay.george', '2026-12-08', -89, 'Higgsfield', 'expense'),
      tx('relay', 'c2', 'relay.george', '2026-12-08', -2300, 'Fornecedor Exemplo', 'supplier'),
    ]
    return []
  }),
}))
function tx(source: string, ext_id: string, account_key: string, day: string, usd: number, vendor: string, kind: string | null) {
  return {
    source, ext_id, account_key, day, amount_usd: usd, amount: usd, counterparty: vendor, description: vendor,
    status: 'settled', raw_category: null, kind, category: null, card_id: null, type: 'ach',
  }
}

const STORES = [
  { id: 'mk', name: 'Loja MK', userId: WEAR, configured: true, profit: 1000, adj: 100 },
  { id: 'd8', name: 'Loja D8', userId: WEAR, configured: true, profit: 500, adj: 0 },
  { id: 'gl', name: 'Loja GL', userId: WEAR, configured: false, profit: 9999, adj: 0 },
  { id: 'ep', name: 'Loja EP', userId: EPOCH, configured: true, profit: 300, adj: 50 },
  { id: 'ch', name: 'Loja CH', userId: EPOCH, configured: true, profit: -20, adj: 0 },
  { id: 'hz', name: 'Loja HZ', userId: HIBI, configured: true, profit: 200, adj: 10 },
  { id: 'hb', name: 'Loja HB', userId: HIBI, configured: true, profit: 700, adj: 0 },
  { id: 'sm', name: 'Loja SM', userId: SM, configured: true, profit: 400, adj: 25 },
]
const ref = (id: string) => {
  const s = STORES.find(x => x.id === id)!
  return { id: s.id, name: s.name, shopName: s.name, domain: null, timezone: 'America/Sao_Paulo', archived: false, userId: s.userId }
}

vi.mock('../../access', () => ({
  listStores: vi.fn(async (viewer: { kind: string; userId?: string }) =>
    STORES.filter(s => (viewer.kind === 'owner' || s.userId === viewer.userId) && !state.archived.includes(s.id)).map(s => ref(s.id))),
}))

vi.mock('../../engine/pnl', async importOriginal => {
  const real = await importOriginal<typeof import('../../engine/pnl')>()
  return {
    ...real,
    computePnL: vi.fn(async (ids: string[], range: { from: string; to: string }) => new Map(ids.map(id => {
      const s = STORES.find(x => x.id === id)!
      // revenue − meta = operatingProfit; refunds = adjustments (the engine's own derive)
      const totals = real.sumPnL([{ ...real.sumPnL([]), revenue: s.profit + 100, metaSpend: 100, refunds: s.adj }])
      return [id, {
        store: { id, name: s.name, domain: null, timezone: 'America/Sao_Paulo', userId: s.userId, archived: false },
        configured: s.configured, range, partial: false, minutesCovered: 1440, cutoffMinutes: null,
        totals, daily: [], hourly: null, countries: null, products: null,
      }]
    }))),
  }
})

import { computePnL } from '../../engine/pnl'
import { assembleAccountCash, coverageNote, loadAccountCash, ACCOUNT_CHARGES_PARTNER_VISIBLE } from '../accountCash'

const OWNER = { kind: 'owner' as const }
const DEC = { from: '2026-12-01', to: '2026-12-11' }
const NOW = new Date('2026-12-11T18:00:00Z')

beforeEach(() => {
  vi.mocked(computePnL).mockClear()
  state.missingTables = false
  state.emptySeed = false
  state.unseeded = []
  state.archived = []
  state.reads = []
  state.sqls = []
  state.coverage = [
    { account_key: 'relay.checking', first_day: '2026-12-01' },
    { account_key: 'epoch.revolut', first_day: '2026-12-01' },
    { account_key: 'relay.george', first_day: '2026-12-01' },
  ]
})

describe('loadAccountCash', () => {
  it('one store shows its whole account, the sibling store priced too', async () => {
    const v = (await loadAccountCash(OWNER, [ref('hb')], DEC, NOW))!
    expect(vi.mocked(computePnL).mock.calls[0][0].sort()).toEqual(['hb', 'hz'])
    expect(v.accounts).toHaveLength(1)
    const h = v.accounts[0]
    expect(h).toMatchObject({ userId: HIBI, name: 'Conta H', excluded: [] })
    expect(h.stores.map(s => s.id).sort()).toEqual(['hb', 'hz'])
    // LINE is paid from another account's bank and routed here; Higgsfield is the bank's own
    expect(h.items.map(i => [i.counterparty, i.amount])).toEqual([['LINE OFFICIAL ACCOUNT', 34.92], ['Higgsfield', 89]])
    expect(h).toMatchObject({ operatingProfit: 900, adjustments: 10, cashResult: 890, charges: 123.92, chargeCount: 2, result: 766.08 })
  })

  it('owner Todas: one row per account in the owner order, and a total', async () => {
    const v = (await loadAccountCash(OWNER, STORES.map(s => ref(s.id)), DEC, NOW))!
    expect(v.accounts.map(a => a.name)).toEqual(['Conta W', 'Conta E', 'Conta H', 'Conta S'])
    expect(v.total).toMatchObject({ operatingProfit: 3080, adjustments: 185, cashResult: 2895, charges: 302.92, result: 2592.08 })
    expect(v.total.result).toBeCloseTo(v.accounts.reduce((s, a) => s + a.result, 0), 6)
  })

  it('leaves the store without cost settings out of the sum, and names it', async () => {
    const v = (await loadAccountCash(OWNER, [ref('mk')], DEC, NOW))!
    const w = v.accounts[0]
    expect(w.excluded).toEqual(['Loja GL'])
    expect(w.stores.map(s => s.id)).toEqual(['mk', 'd8'])
    expect(w.operatingProfit).toBe(1500)
  })

  it('result = Σ judged cashResult − charges; Meta and the supplier are not charges', async () => {
    const v = (await loadAccountCash(OWNER, [ref('mk'), ref('ep')], DEC, NOW))!
    const [w, e] = v.accounts
    expect(w).toMatchObject({ cashResult: 1400, charges: 150, result: 1250 })
    expect(w.out).toMatchObject([{ reason: 'meta', count: 1, total: 900 }])
    expect(e).toMatchObject({ cashResult: 230, charges: 29, result: 201 })
  })

  it('an account with no bank has no charges read, and says so (not a plain $0)', async () => {
    const s = (await loadAccountCash(OWNER, [ref('sm')], DEC, NOW))!.accounts[0]
    expect(s).toMatchObject({ userId: SM, charges: 0, chargeCount: 0, items: [], cashResult: 375, result: 375, coverageFrom: null, coverageNote: 'sem banco lido' })
    const h = (await loadAccountCash(OWNER, [ref('hb')], DEC, NOW))!.accounts[0]
    expect(h.coverageNote).toBeNull()
  })

  it('a partner gets nothing while the flag is off', async () => {
    expect(ACCOUNT_CHARGES_PARTNER_VISIBLE).toBe(false)
    expect(await loadAccountCash({ kind: 'partner', userId: HIBI }, [ref('hb')], DEC, NOW)).toBeNull()
    expect(computePnL).not.toHaveBeenCalled()
  })

  it('is off (null) where the tables do not exist yet', async () => {
    state.missingTables = true
    expect(await loadAccountCash(OWNER, [ref('hb')], DEC, NOW)).toBeNull()
  })

  it('is off (null) where the tables exist but are not seeded yet (migrate.js runs on every boot)', async () => {
    state.emptySeed = true
    expect(await loadAccountCash(OWNER, [ref('hb')], DEC, NOW)).toBeNull()
    expect(await loadAccountCash(OWNER, STORES.map(s => ref(s.id)), DEC, NOW)).toBeNull()
    expect(computePnL).not.toHaveBeenCalled()
  })

  it('shows only accounts the seed names', async () => {
    state.unseeded = [SM]
    expect(await loadAccountCash(OWNER, [ref('sm')], DEC, NOW)).toBeNull()
    const v = (await loadAccountCash(OWNER, STORES.map(s => ref(s.id)), DEC, NOW))!
    expect(v.accounts.map(a => a.name)).toEqual(['Conta W', 'Conta E', 'Conta H'])
  })

  it('an archived store shown alone gets nothing (as on /m); Todas leaves it out', async () => {
    state.archived = ['hb']
    expect(await loadAccountCash(OWNER, [ref('hb')], DEC, NOW)).toBeNull()
    expect(computePnL).not.toHaveBeenCalled()
    const v = (await loadAccountCash(OWNER, [ref('hb'), ref('hz')], DEC, NOW))!
    expect(v.accounts[0].stores.map(s => s.id)).toEqual(['hz'])
  })

  it('reads bank rows from 20 days before the window (to pair returns) to 10 after', async () => {
    await loadAccountCash(OWNER, [ref('hb')], DEC, NOW)
    const sql = state.sqls.find(q => q.includes('FROM finance_transactions') && q.includes('BETWEEN'))!
    expect(sql).toContain('BETWEEN ($3::date - 20) AND ($4::date + 10)')
  })

  it('names a bank not read for over a day while the window reaches it', async () => {
    state.reads = [{ key: 'relay.george', at: '2026-12-09T17:00:00.000Z', day: '2026-12-09', label: '09/12 14:00' }]
    const old = (await loadAccountCash(OWNER, [ref('hb')], DEC, NOW))!.accounts[0]
    expect(old.coverageNote).toBe('banco lido até 09/12 14:00')
    const before = (await loadAccountCash(OWNER, [ref('hb')], { from: '2026-12-01', to: '2026-12-08' }, NOW))!.accounts[0]
    expect(before.coverageNote).toBeNull()
    const nov = (await loadAccountCash(OWNER, [ref('hb')], { from: '2026-11-01', to: '2026-12-11' }, NOW))!.accounts[0]
    expect(nov.coverageNote).toBe('banco lido desde 01/12 · banco lido até 09/12 14:00')
    state.reads = [{ key: 'relay.george', at: '2026-12-11T17:00:00.000Z', day: '2026-12-11', label: '11/12 14:00' }]
    expect((await loadAccountCash(OWNER, [ref('hb')], DEC, NOW))!.accounts[0].coverageNote).toBeNull()
  })

  it('says where the bank history starts when the window begins earlier', async () => {
    const nov = (await loadAccountCash(OWNER, [ref('hb')], { from: '2026-11-01', to: '2026-12-11' }, NOW))!.accounts[0]
    expect(nov).toMatchObject({ coverageFrom: '2026-12-01', coverageNote: 'banco lido desde 01/12' })
    const dec = (await loadAccountCash(OWNER, [ref('hb')], DEC, NOW))!.accounts[0]
    expect(dec.coverageNote).toBeNull()
  })
})

describe('assembleAccountCash / coverageNote', () => {
  it('uses the latest-starting bank of the account', () => {
    expect(coverageNote({ from: '2026-12-01', to: '2026-12-11' }, '2026-12-03')).toBe('banco lido desde 03/12')
    expect(coverageNote({ from: '2026-12-03', to: '2026-12-11' }, '2026-12-03')).toBeNull()
    const v = assembleAccountCash({
      range: DEC, userIds: ['u'], accounts: [], bankKeys: { 'k.a': 'u', 'k.b': 'u' }, stores: [], decisions: [],
      coverageFrom: { 'k.a': '2026-12-01', 'k.b': '2026-12-05' },
    })
    expect(v.accounts[0]).toMatchObject({ name: 'Conta', coverageFrom: '2026-12-05', coverageNote: 'banco lido desde 05/12', result: 0 })
  })
})
