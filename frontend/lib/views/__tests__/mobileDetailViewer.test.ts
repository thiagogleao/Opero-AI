/**
 * The phone's detail tabs per viewer (owner or a partner link): an identical
 * request in flight is shared only by the SAME viewer, and a sales store the
 * viewer cannot see is never listed, not even by id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreRef } from '../../access'
import type { CountryReport, CountryRow } from '../../data/countries'
import type { PnL } from '../../engine/pnl'
import { viewerStores } from '../../period'

const m = vi.hoisted(() => ({ getCountryReport: vi.fn() }))
vi.mock('../../data/countries', async orig => ({
  ...(await orig<typeof import('../../data/countries')>()),
  getCountryReport: m.getCountryReport,
}))

const { mobileDetailOnce } = await import('../mobileDetail')

const ref = (id: string): StoreRef => ({
  id, name: id.toUpperCase(), shopName: id, domain: null, timezone: 'America/Sao_Paulo', archived: false, userId: null,
})
const ADS = ref('loja-ads')
const SALES = ref('loja-outra-conta')

const row = (c: string, orders: number, revenue: number, contribution: number): CountryRow => ({
  country: c, name: c, orders, revenue, revenueShare: null, variableCosts: revenue - contribution, contribution,
  contributionMargin: null, contributionPerOrder: null, smallSample: true, meta: { spend: 0, purchases: 0, purchaseValue: 0, capturePct: null },
})
const report = (): CountryReport => ({
  storeId: ADS.id, range: { from: '2026-11-10', to: '2026-11-16' }, configured: true,
  rows: [row('US', 4, 400, 100)],
  totals: { revenue: 400, orders: 4, contribution: 100 } as unknown as PnL,
  sharedAdAccounts: [],
  meta: { label: 'l', caveat: 'c', coveredSpend: 80, totalSpend: 100, coveragePct: 80, missingDays: [] },
  notes: [],
  // Campaigns on ADS's account whose sales landed in a store of ANOTHER account.
  sharedLeftOut: { campaigns: 2, spend: 50, purchases: 3, purchaseValue: 90, salesStoreIds: [SALES.id] },
})

const vs = viewerStores([{ id: ADS.id, name: ADS.name, timezone: ADS.timezone, archived: false, archivedAt: null }])
const NOW = new Date('2026-11-17T15:00:00.000Z')
const q = { section: 'paises' as const, period: '7d' as const, from: null, to: null, store: ADS.id, storeKey: ADS.id }
const ownerCtx = { viewerKey: 'owner', storeNames: new Map([[ADS.id, 'ADS'], [SALES.id, 'OUTRA']]), viewerStores: vs, now: NOW }
const partnerCtx = { viewerKey: 'partner:user_fake_a', storeNames: new Map([[ADS.id, 'ADS']]), viewerStores: vs, now: NOW }

beforeEach(() => m.getCountryReport.mockReset())

describe('mobileDetailOnce per viewer', () => {
  it('an owner build and a partner build of the same store and period run apart and answer apart', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    m.getCountryReport.mockImplementation(async () => { await gate; return report() })

    const owner = mobileDetailOnce(q, [ADS], ownerCtx)
    const partner = mobileDetailOnce(q, [ADS], partnerCtx)
    // Both are in flight at once: the partner must not join the owner's promise.
    expect(partner).not.toBe(owner)
    release()
    const [o, p] = await Promise.all([owner, partner])
    expect(m.getCountryReport).toHaveBeenCalledTimes(2)

    if (o.section !== 'paises' || p.section !== 'paises') throw new Error('wrong section')
    expect(o.sharedLeftOut[0].salesStores).toEqual([{ id: SALES.id, name: 'OUTRA' }])
    expect(o.sharedLeftOut[0].salesStoreIds).toEqual([SALES.id])
    // The partner's answer holds neither the other account's name nor its id.
    expect(p.sharedLeftOut[0].salesStores).toEqual([])
    expect(p.sharedLeftOut[0].salesStoreIds).toEqual([])
    expect(JSON.stringify(p)).not.toContain(SALES.id)
    expect(JSON.stringify(p)).not.toContain('OUTRA')
  })

  it('two partners of different accounts never share a build either', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    m.getCountryReport.mockImplementation(async () => { await gate; return report() })
    const a = mobileDetailOnce(q, [ADS], partnerCtx)
    const b = mobileDetailOnce(q, [ADS], { ...partnerCtx, viewerKey: 'partner:user_fake_b' })
    expect(b).not.toBe(a)
    release()
    await Promise.all([a, b])
  })

  it('the same viewer asking twice still shares one build', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    m.getCountryReport.mockImplementation(async () => { await gate; return report() })
    const a = mobileDetailOnce(q, [ADS], partnerCtx)
    const b = mobileDetailOnce(q, [ADS], { ...partnerCtx, storeNames: new Map([[ADS.id, 'ADS']]) })
    expect(b).toBe(a)
    release()
    await a
    expect(m.getCountryReport).toHaveBeenCalledTimes(1)
  })
})
