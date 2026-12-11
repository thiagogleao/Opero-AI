/**
 * metaChargesSince: the Meta charges that come off the MOKOO Balance. The
 * database (ad account sources), the FX rate and the Graph API are mocked, so
 * no real account is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../db', () => ({
  query: vi.fn(async () => [
    { account_id: 'act_1', tenant_id: 'shop-a', store: 'A', token: 'tok', app_id: null, app_secret: null },
    { account_id: 'act_9', tenant_id: 'shop-b', store: 'B', token: 'tok-b', app_id: null, app_secret: null },
  ]),
}))
vi.mock('../sync/fx', () => ({ usdRate: vi.fn(async () => 1) }))

const { metaChargesSince } = await import('../finance/meta')

const g = globalThis as unknown as { __operoMetaCharges?: unknown; __operoMetaChargesFail?: unknown }
const charge = (time: string, cents: number, id: string) => ({
  event_type: 'ad_account_billing_charge', event_time: time,
  extra_data: JSON.stringify({ currency: 'USD', new_value: cents, transaction_id: id, type: 'payment_amount' }),
})
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  delete g.__operoMetaCharges
  delete g.__operoMetaChargesFail
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const SINCE = '2026-12-11T13:32:00.000Z'

describe('metaChargesSince', () => {
  it('reads only the store’s own accounts, category BUDGET, charges after since', async () => {
    fetchMock.mockResolvedValueOnce(ok({ data: [
      charge('2026-12-12T09:00:00+0000', 200050, 't2'),
      { event_type: 'update_campaign_budget', event_time: '2026-12-12T08:00:00+0000', extra_data: '{}' },
      charge('2026-12-11T02:49:46+0000', 200144, 't1'), // before since (Graph may still send it)
    ] }))
    const r = await metaChargesSince('shop-a', SINCE)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0][0]))
    expect(url.pathname).toMatch(/\/act_1\/activities$/)
    expect(url.searchParams.get('category')).toBe('BUDGET')
    expect(url.searchParams.get('since')).toBe(String(Math.floor(Date.parse(SINCE) / 1000)))
    expect(url.searchParams.has('access_token')).toBe(false) // the token goes in the header
    expect(r.charges.map(c => [c.id, c.amountUsd])).toEqual([['t2', 2000.5]])
    expect(r.pending).toEqual([])
    expect(r.unread).toEqual([])
  })

  it('a charge after the owed amount was read waits in pending (the meta line still has it)', async () => {
    fetchMock.mockResolvedValueOnce(ok({ data: [charge('2026-12-12T10:05:00+0000', 200000, 'late'), charge('2026-12-12T09:00:00+0000', 100000, 'early')] }))
    const r = await metaChargesSince('shop-a', SINCE, { until: { act_1: '2026-12-12T10:00:00.000Z' } })
    expect(r.charges.map(c => c.id)).toEqual(['early'])
    expect(r.pending.map(c => c.id)).toEqual(['late'])
  })

  it('re-reads a cached list older than the owed amount, and uses it otherwise', async () => {
    fetchMock.mockResolvedValue(ok({ data: [] }))
    await metaChargesSince('shop-a', SINCE)
    await metaChargesSince('shop-a', SINCE) // cache hit
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await metaChargesSince('shop-a', SINCE, { until: { act_1: new Date(Date.now() + 1000).toISOString() } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('follows the cursor and stops once a page reaches back past since', async () => {
    fetchMock
      .mockResolvedValueOnce(ok({ data: [charge('2026-12-13T00:00:00+0000', 100, 'a')], paging: { next: 'https://graph.facebook.com/v20.0/act_1/activities?access_token=SECRET&after=CUR&limit=100&category=BUDGET' } }))
      .mockResolvedValueOnce(ok({ data: [charge('2026-12-12T00:00:00+0000', 200, 'b'), charge('2026-12-10T00:00:00+0000', 300, 'old')], paging: { next: 'https://graph.facebook.com/v20.0/act_1/activities?after=CUR2' } }))
    const r = await metaChargesSince('shop-a', SINCE)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const second = new URL(String(fetchMock.mock.calls[1][0]))
    expect(second.searchParams.get('after')).toBe('CUR')
    expect(second.searchParams.has('access_token')).toBe(false)
    expect(r.charges.map(c => c.id)).toEqual(['b', 'a'])
  })

  it('a failed read is named, keeps the last good list, and is not retried for 10 minutes', async () => {
    fetchMock.mockResolvedValueOnce(ok({ data: [charge('2026-12-12T09:00:00+0000', 100000, 'kept')] }))
    await metaChargesSince('shop-a', SINCE)
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: 17, message: 'limit for token tok' } }), { status: 400 }))
    const fresh = await metaChargesSince('shop-a', SINCE, { fresh: true })
    expect(fresh.charges.map(c => c.id)).toEqual(['kept'])
    expect(fresh.unread).toEqual([{ accountId: 'act_1', reason: 'Meta recusou (código 17); mantido o lido antes' }])
    expect(JSON.stringify(fresh)).not.toContain('tok')
    const calls = fetchMock.mock.calls.length
    // the owed amount was re-read: the cache is too old, but the failure is recent
    const again = await metaChargesSince('shop-a', SINCE, { until: { act_1: new Date(Date.now() + 1000).toISOString() } })
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(again.unread).toHaveLength(1)
  })

  it('a store with no ad account has nothing to subtract', async () => {
    const r = await metaChargesSince('shop-z', SINCE)
    expect(r).toEqual({ charges: [], pending: [], unread: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
