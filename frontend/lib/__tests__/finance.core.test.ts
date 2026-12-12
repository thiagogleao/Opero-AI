import { beforeEach, describe, expect, it, vi } from 'vitest'

// The model's arithmetic is pure; nothing here touches the database.
vi.mock('../db', () => ({ query: vi.fn(), pool: {} }))
vi.mock('../finance/meta', () => ({ metaOwed: vi.fn() }))
vi.mock('../finance/supplier', () => ({ latestDueByTenant: vi.fn(), supplierPaymentsSince: vi.fn() }))
vi.mock('../finance/transactions', () => ({ inTransit: vi.fn() }))

import { bankWindow, closeDayIfDue, computeOperations, computeTotals, estimateBalance, freshness, instantOrNow, type RawLine, type RawOperation } from '../finance/core'
import { query } from '../db'
import { metaOwed } from '../finance/meta'

const NOW = new Date('2026-12-11T15:00:00Z')
const line = (over: Partial<RawLine>): RawLine => ({
  id: 1, key: 'x', name: 'x', kind: 'manual', sign: 1, tenantId: null,
  value: 0, at: NOW.toISOString(), source: 'manual', error: null, detail: null, ...over,
})

describe('computeOperations', () => {
  it('applies sign per line and share per operation', () => {
    const ops: RawOperation[] = [{
      id: 1, key: 'relay', name: 'Relay', share: 0.5, note: '',
      lines: [
        line({ id: 1, key: 'relay.bank', kind: 'pushed', value: 1000 }),
        line({ id: 2, key: 'relay.shopify', kind: 'shopify_payments', value: 300 }),
        line({ id: 3, key: 'relay.supplier', kind: 'supplier', sign: -1, value: 200 }),
        line({ id: 4, key: 'relay.meta', kind: 'meta', sign: -1, value: 50.5 }),
      ],
    }]
    const [op] = computeOperations(ops, NOW)
    expect(op.gross).toBe(1049.5)
    expect(op.mine).toBe(524.75)
    expect(op.lines.map(l => l.signed)).toEqual([1000, 300, -200, -50.5])
    expect(op.lines[3].mine).toBe(-25.25)
  })

  it('counts a missing value as zero and marks it missing', () => {
    const [op] = computeOperations([{ id: 1, key: 'a', name: 'A', share: 1, note: '', lines: [line({ value: null, at: null })] }], NOW)
    expect(op.gross).toBe(0)
    expect(op.lines[0].freshness).toBe('missing')
  })

  it('keeps 1/3 shares exact to the cent', () => {
    const [op] = computeOperations([{ id: 1, key: 't', name: 'T', share: 1 / 3, note: '', lines: [line({ value: 300 })] }], NOW)
    expect(op.mine).toBe(100)
  })
})

describe('computeTotals', () => {
  it('adds the owner parts, entries by certainty, and reports Meta separately', () => {
    const ops = computeOperations([
      { id: 1, key: 'a', name: 'A', share: 1, note: '', lines: [line({ value: 1000 })] },
      { id: 2, key: 'b', name: 'B', share: 0.5, note: '', lines: [line({ value: 400 }), line({ kind: 'meta', sign: -1, value: 100 })] },
    ], NOW)
    const t = computeTotals(ops, [{ amount: 100, certainty: 'Certo' }, { amount: 50, certainty: 'Incerto' }])
    expect(t).toEqual({ total: 1150, guaranteed: 1250, projection: 1300, metaMine: -50 })
  })
})

describe('freshness', () => {
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString()
  it('ages automatic readings in hours', () => {
    expect(freshness('wise', hoursAgo(1), NOW)).toBe('ok')
    expect(freshness('wise', hoursAgo(4), NOW)).toBe('old')
    expect(freshness('wise', hoursAgo(13), NOW)).toBe('stale')
  })
  it('gives the PC task a day before calling it stale', () => {
    expect(freshness('pushed', hoursAgo(8), NOW)).toBe('ok')
    expect(freshness('pushed', hoursAgo(20), NOW)).toBe('old')
    expect(freshness('pushed', hoursAgo(27), NOW)).toBe('stale')
  })
  it('never ages a fixed typed value', () => {
    expect(freshness('manual', hoursAgo(24 * 90), NOW)).toBe('ok')
  })
})

describe('estimateBalance (MOKOO Shopify Balance)', () => {
  const anchor = { amount: 3566.09, at: '2026-12-11T05:12:00.000Z', includedPayoutIds: ['p1', 'p2'], cutoffDate: '2026-12-04' }
  const payouts = [
    { id: 'p1', status: 'PAID', date: '2026-12-10', amount: 990.39 },   // already in the typed value
    { id: 'p2', status: 'PAID', date: '2026-12-10', amount: 13.04 },    // already in the typed value
    { id: 'p3', status: 'PAID', date: '2026-12-11', amount: 1474.28 },  // landed after
    { id: 'p4', status: 'SCHEDULED', date: '2026-12-11', amount: 378.7 }, // not in the bank yet
    { id: 'p0', status: 'PAID', date: '2026-11-30', amount: 500 },     // older than the cutoff
  ]
  it('adds PAID payouts not in the typed value and subtracts supplier payments after it', () => {
    const r = estimateBalance(anchor, payouts, [
      { at: '2026-12-10T12:00:00.000Z', amount: 999 }, // before the anchor: ignored
      { at: '2026-12-12T01:00:00.000Z', amount: 1000 },
    ])
    expect(r.added.map(a => a.id)).toEqual(['p3'])
    expect(r.paid).toEqual([{ at: '2026-12-12T01:00:00.000Z', amount: 1000 }])
    expect(r.value).toBe(4040.37)
  })
  it('subtracts what Meta billed the Balance card after the typed value, not before', () => {
    const r = estimateBalance(anchor, payouts.filter(p => p.id !== 'p3'), [], { metaCharged: [
      { id: 'm0', at: '2026-12-11T02:49:46.000Z', amountUsd: 2001.44 }, // before the anchor: already in it
      { id: 'm1', at: '2026-12-12T09:00:00.000Z', amountUsd: 2000.5 },
    ] })
    expect(r.charged.map(c => c.id)).toEqual(['m1'])
    expect(r.value).toBe(1565.59)
  })
  it('is the typed value itself right after typing', () => {
    expect(estimateBalance(anchor, payouts.filter(p => p.id !== 'p3'), []).value).toBe(3566.09)
  })

  it('does not subtract a payment whose statement window opened before the anchor', () => {
    // statements Thu 00:37 (due 1000) and Fri 00:37 (previous 0); Balance typed Thu 05:12, after paying
    const bracketing = { from: '2026-12-11T00:37:00.000Z', at: '2026-12-12T00:37:00.000Z', amount: 1000 }
    const r = estimateBalance(anchor, payouts.filter(p => p.id !== 'p3'), [bracketing])
    expect(r.paid).toEqual([])
    expect(r.straddling).toEqual([bracketing])
    expect(r.value).toBe(3566.09)
  })

  it('subtracts a payment whose window opened at or after the anchor', () => {
    const later = { from: '2026-12-12T00:37:00.000Z', at: '2026-12-13T00:37:00.000Z', amount: 1000 }
    const r = estimateBalance(anchor, payouts.filter(p => p.id !== 'p3'), [later])
    expect(r.paid).toEqual([later])
    expect(r.straddling).toEqual([])
    expect(r.value).toBe(2566.09)
  })

  it('flags a full payout list that no longer reaches back to the cutoff', () => {
    const recent = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, status: 'PAID', date: '2026-12-10', amount: 1 }))
    expect(estimateBalance(anchor, recent, []).truncated).toBe(true)
    // one payout at or before the cutoff: the list covers the whole window
    expect(estimateBalance(anchor, [...recent.slice(1), { id: 'old', status: 'PAID', date: '2026-12-04', amount: 1 }], []).truncated).toBe(false)
    // a short list is everything there is
    expect(estimateBalance(anchor, recent.slice(1), []).truncated).toBe(false)
  })
})

describe('closeDayIfDue', () => {
  const q = vi.mocked(query)
  const meta = vi.mocked(metaOwed)
  let inserted: unknown[][] = []

  beforeEach(() => {
    inserted = []
    q.mockReset()
    q.mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/FROM finance_operations WHERE archived_at IS NULL LIMIT 1/.test(sql)) return [{ '?column?': 1 }]
      if (/FROM finance_snapshots WHERE day = \$1 AND source = 'auto'/.test(sql)) return []
      if (/SELECT id, key, name, share, note FROM finance_operations/.test(sql)) return [{ id: 1, key: 'op', name: 'Op', share: '1', note: '' }]
      if (/FROM finance_lines l JOIN finance_operations o/.test(sql)) {
        return [{ id: 10, operation_id: 1, key: 'op.meta', name: 'Meta', kind: 'meta', sign: -1, tenant_id: 't1', config: {} }]
      }
      if (/INSERT INTO finance_snapshots/.test(sql)) { inserted.push(params ?? []); return [] }
      return []
    }) as unknown as typeof query)
  })

  const partial = {
    total: 100, at: '2026-12-12T02:52:00.000Z',
    accounts: [{ accountId: 'act_1', name: 'a', tenantId: 't1', store: 's', currency: 'USD', status: 1, owedUsd: 100 }],
    unread: [{ accountId: 'act_2', store: 's', tenantId: 't1', reason: 'sem resposta do Meta' }],
  }

  it('writes an incomplete close as live (meta_owed NULL) before the seal minute, so it retries', async () => {
    meta.mockResolvedValue(partial)
    const r = await closeDayIfDue(new Date('2026-12-12T02:52:00Z')) // 23:52 Brasília
    expect(r).toMatchObject({ closed: false, day: '2026-12-11', incomplete: true })
    expect(inserted).toHaveLength(1)
    expect(inserted[0][4]).toBeNull()        // meta_owed
    expect(inserted[0][7]).toBe('live')      // source
  })

  it('seals an incomplete day anyway on the last tick', async () => {
    meta.mockResolvedValue(partial)
    const r = await closeDayIfDue(new Date('2026-12-12T02:57:00Z')) // 23:57 Brasília
    expect(r).toMatchObject({ closed: true, incomplete: true })
    expect(inserted[0][4]).toBeNull()
    expect(inserted[0][7]).toBe('auto')
  })

  it('seals a complete day at the first tick', async () => {
    meta.mockResolvedValue({ ...partial, unread: [] })
    const r = await closeDayIfDue(new Date('2026-12-12T02:52:00Z'))
    expect(r).toMatchObject({ closed: true, incomplete: false })
    expect(inserted[0][4]).toBe(-100)
    expect(inserted[0][7]).toBe('auto')
  })
})

describe('instantOrNow', () => {
  it('refuses readings from the future', () => {
    expect(() => instantOrNow('2026-12-11T16:00:00Z', NOW)).toThrow('futuro')
    expect(instantOrNow('2026-12-11T14:00:00Z', NOW)).toBe('2026-12-11T14:00:00.000Z')
    expect(instantOrNow(undefined, NOW)).toBe(NOW.toISOString())
  })
})

describe('bankWindow (how far back a pushed bank reading covers its movements)', () => {
  it("uses the reading's own window", () => {
    expect(bankWindow({ amount: 100, detail: { txFrom: '2026-12-08' } }, { amount: 100, txFrom: '2026-12-01' })).toBe('2026-12-08')
  })
  it('borrows the last window when the balance did not move', () => {
    expect(bankWindow({ amount: 1384.57, detail: { current: 1384.57 } }, { amount: 1384.57, txFrom: '2026-12-01' })).toBe('2026-12-01')
  })
  it('does not borrow when the balance moved (a deposit may be missing)', () => {
    expect(bankWindow({ amount: 1484.57, detail: null }, { amount: 1384.57, txFrom: '2026-12-01' })).toBeNull()
  })
  it('nothing to go on', () => {
    expect(bankWindow({ amount: 10, detail: null }, null)).toBeNull()
    expect(bankWindow(null, { amount: 10, txFrom: '2026-12-01' })).toBeNull()
    expect(bankWindow({ amount: null, detail: { txFrom: '2026-12-01' } }, null)).toBeNull()
  })
})
