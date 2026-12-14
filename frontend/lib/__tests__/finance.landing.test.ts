import { describe, expect, it } from 'vitest'
import { paidNotLanded, addBankingDays, MAX_DAYS } from '../finance/landing'

const bank = (key: string, txFrom: string | null = '2026-12-01') => ({ key, at: '2026-12-11T12:00:00Z', txFrom })
const dep = (accountKey: string, occurredAt: string, amountUsd: number, text = 'SHOPIFY SHOPIFY') => ({ accountKey, occurredAt, amountUsd, text })
const pay = (id: string, date: string, amount: number, status = 'PAID') => ({ id, status, date, amount })

describe('paidNotLanded', () => {
  it('a PAID payout with no deposit yet counts; one already deposited does not', () => {
    const r = paidNotLanded({
      banks: [bank('relay.george')],
      stores: [{ lineId: 1, payouts: [pay('a', '2026-12-11', 527.18), pay('b', '2026-12-11', 354.88), pay('c', '2026-12-10', 604.95), pay('d', '2026-12-12', 146.81, 'SCHEDULED')] }],
      deposits: [dep('relay.george', '2026-12-11T09:01:11Z', 354.88), dep('relay.george', '2026-12-11T09:20:56Z', 604.95)],
      today: '2026-12-11',
    })
    expect(r.note).toBeNull()
    expect(r.perLine.get(1)).toEqual([{ id: 'a', date: '2026-12-11', amount: 527.18 }])
  })

  it('Revolut keeps $0.20 of each deposit: still the same payout', () => {
    const r = paidNotLanded({
      banks: [bank('epoch.revolut')],
      stores: [{ lineId: 2, payouts: [pay('x', '2026-12-09', 1789.54), pay('y', '2026-12-09', 300.81)] }],
      deposits: [dep('epoch.revolut', '2026-12-10T05:00:00Z', 1789.34, 'Payment from Shopify - Shopify'), dep('epoch.revolut', '2026-12-10T05:00:00Z', 300.61, 'Payment from Shopify - TRANSFER')],
      today: '2026-12-11',
    })
    expect(r.perLine.size).toBe(0)
  })

  it('without the movements window the box counts nothing extra and says so', () => {
    const r = paidNotLanded({ banks: [bank('relay.japao'), bank('relay.george', null)], stores: [{ lineId: 1, payouts: [pay('a', '2026-12-11', 50)] }], deposits: [], today: '2026-12-11' })
    expect(r.perLine.size).toBe(0)
    expect(r.note).toMatch(/não conferidos/)
  })

  it('payouts dated before the window start (or older than MAX_DAYS) are not judged', () => {
    const r = paidNotLanded({
      banks: [bank('relay.japao', '2026-12-09')],
      stores: [{ lineId: 1, payouts: [pay('old', '2026-12-09', 100), pay('new', '2026-12-10', 200)] }],
      deposits: [], today: '2026-12-11',
    })
    expect(r.perLine.get(1)?.map(p => p.id)).toEqual(['new'])
    const stale = paidNotLanded({ banks: [bank('relay.japao', '2026-11-01')], stores: [{ lineId: 1, payouts: [pay('s', '2026-12-01', 80)] }], deposits: [], today: '2026-12-11' })
    expect(MAX_DAYS).toBe(7)
    expect(stale.perLine.size).toBe(0)
  })

  it('one deposit lands one payout; an older payout claims it first', () => {
    const r = paidNotLanded({
      banks: [bank('relay.checking', '2026-12-01')],
      stores: [{ lineId: 3, payouts: [pay('p1', '2026-12-08', 83), pay('p2', '2026-12-10', 83)] }],
      deposits: [dep('relay.checking', '2026-12-09T09:00:00Z', 83)],
      today: '2026-12-11',
    })
    expect(r.perLine.get(3)?.map(p => p.id)).toEqual(['p2'])
  })

  it('an exact deposit in another account wins over a fee-short one (two stores, one box)', () => {
    const r = paidNotLanded({
      banks: [bank('relay.george'), bank('relay.checking')],
      stores: [{ lineId: 1, payouts: [pay('hz', '2026-12-09', 57.38)] }, { lineId: 2, payouts: [pay('dj', '2026-12-09', 57.53)] }],
      deposits: [dep('relay.george', '2026-12-10T08:41:39Z', 57.38), dep('relay.checking', '2026-12-10T09:20:09Z', 57.53)],
      today: '2026-12-11',
    })
    expect(r.perLine.size).toBe(0)
  })

  it('a deposit after its account\'s balance reading does not count as landed', () => {
    const r = paidNotLanded({
      banks: [{ key: 'relay.george', at: '2026-12-11T02:20:00Z', txFrom: '2026-12-01' }],
      stores: [{ lineId: 1, payouts: [pay('a', '2026-12-10', 354.88)] }],
      deposits: [dep('relay.george', '2026-12-11T09:01:11Z', 354.88)],
      today: '2026-12-11',
    })
    expect(r.perLine.get(1)?.map(p => p.id)).toEqual(['a'])
  })

  it('a payout PAID 2+ days before the reading without a deposit means incomplete movements: nothing added', () => {
    const r = paidNotLanded({
      banks: [bank('relay.japao', '2026-12-01')],
      stores: [{ lineId: 1, payouts: [pay('old', '2026-12-07', 4193.46), pay('new', '2026-12-11', 129.01)] }],
      deposits: [], today: '2026-12-11',
    })
    expect(r.perLine.size).toBe(0)
    expect(r.note).toMatch(/incompletos/)
  })

  it('over a weekend, Friday to Sunday payouts are not overdue: they land on Monday and all still count', () => {
    const r = paidNotLanded({
      banks: [{ key: 'epoch.revolut', at: '2026-12-13T22:37:00Z', txFrom: '2026-12-03' }],
      stores: [{ lineId: 1, payouts: [pay('fri', '2026-12-11', 156.64), pay('sat', '2026-12-12', 261.91), pay('sun', '2026-12-13', 67.9)] }],
      deposits: [], today: '2026-12-13',
    })
    expect(r.note).toBeNull()
    expect(r.perLine.get(1)?.map(p => p.id)).toEqual(['fri', 'sat', 'sun'])
  })

  it('a Friday payout still without a deposit on Wednesday means incomplete movements', () => {
    const r = paidNotLanded({
      banks: [{ key: 'epoch.revolut', at: '2026-12-16T12:00:00Z', txFrom: '2026-12-03' }],
      stores: [{ lineId: 1, payouts: [pay('fri', '2026-12-11', 156.64)] }],
      deposits: [], today: '2026-12-16',
    })
    expect(r.perLine.size).toBe(0)
    expect(r.note).toMatch(/incompletos/)
  })

  it('Christmas is not a banking day: a 24/12 payout is not overdue on 28/12', () => {
    expect(addBankingDays('2026-12-24', 2)).toBe('2026-12-29')
    expect(addBankingDays('2026-12-11', 1)).toBe('2026-12-14')
  })

  it('a Tokyo store payout dated tomorrow (São Paulo) and already PAID still counts', () => {
    const r = paidNotLanded({
      banks: [{ key: 'relay.japao', at: '2026-12-11T02:50:00Z', txFrom: '2026-12-01' }],
      stores: [{ lineId: 1, payouts: [pay('jp', '2026-12-11', 5338.32)] }],
      deposits: [], today: '2026-12-10',
    })
    expect(r.perLine.get(1)?.map(p => p.id)).toEqual(['jp'])
  })

  it('a non-Shopify credit of the same amount is not a landing', () => {
    const r = paidNotLanded({
      banks: [bank('relay.george')],
      stores: [{ lineId: 1, payouts: [pay('a', '2026-12-10', 100)] }],
      deposits: [dep('relay.george', '2026-12-10T10:00:00Z', 100, ' From Business Checking')],
      today: '2026-12-11',
    })
    expect(r.perLine.get(1)?.length).toBe(1)
  })
})
