import { describe, it, expect } from 'vitest'
import { landingSince, metaNotLanded, metaPaidByBanks, MAX_DAYS, MAX_LOOKBACK_DAYS, type AdDebit, type MetaBilled } from '../finance/metaLanding'

const bank = { key: 'bank.a', at: '2026-12-12T18:00:00.000Z' }
const charge = (over: Partial<MetaBilled> = {}): MetaBilled =>
  ({ lineId: 1, id: 'c1', at: '2026-12-12T15:20:00.000Z', currency: 'USD', amountUsd: 2000, ...over })
const debit = (over: Partial<AdDebit> = {}): AdDebit =>
  ({ accountKey: 'bank.a', occurredAt: '2026-12-12T15:20:05.000Z', amountUsd: 2000, counted: true, ...over })
const since = '2026-12-08T18:00:00.000Z'

describe('metaNotLanded', () => {
  it('keeps a charge with no bank debit (after the last push, or a card hold not counted)', () => {
    const res = metaNotLanded({ charges: [charge()], debits: [debit({ counted: false })], banks: [bank], since })
    expect(res.get(1)).toEqual([{ id: 'c1', at: '2026-12-12T15:20:00.000Z', amountUsd: 2000 }])
  })

  it('drops a charge the bank already counts', () => {
    const res = metaNotLanded({ charges: [charge()], debits: [debit()], banks: [bank], since })
    expect(res.size).toBe(0)
  })

  it('a debit after the bank reading is not in that balance yet', () => {
    const res = metaNotLanded({ charges: [charge()], debits: [debit({ occurredAt: '2026-12-12T19:00:00.000Z' })], banks: [bank], since })
    expect(res.get(1)).toHaveLength(1)
  })

  it('a debit in a bank outside the box proves nothing', () => {
    const res = metaNotLanded({ charges: [charge()], debits: [debit({ accountKey: 'bank.b' })], banks: [bank], since })
    expect(res.get(1)).toHaveLength(1)
  })

  it('USD must match to the cent; each debit proves one charge', () => {
    const two = [charge({ id: 'a', amountUsd: 100.06 }), charge({ id: 'b', amountUsd: 100.03, at: '2026-12-12T16:00:00.000Z' })]
    const res = metaNotLanded({ charges: two, debits: [debit({ amountUsd: 100.06 })], banks: [bank], since })
    expect(res.get(1)?.map(c => c.id)).toEqual(['b'])
    const same = metaNotLanded({ charges: [charge({ id: 'a', amountUsd: 100 }), charge({ id: 'b', amountUsd: 100 })], debits: [debit({ amountUsd: 100 })], banks: [bank], since })
    expect(same.get(1)).toHaveLength(1)
  })

  it('another currency matches within the FX tolerance', () => {
    const yen = charge({ currency: 'JPY', amountUsd: 650 })
    expect(metaNotLanded({ charges: [yen], debits: [debit({ amountUsd: 662 })], banks: [bank], since }).size).toBe(0)
    expect(metaNotLanded({ charges: [yen], debits: [debit({ amountUsd: 700 })], banks: [bank], since }).get(1)).toHaveLength(1)
  })

  it('a debit far from the charge date does not match it', () => {
    const res = metaNotLanded({ charges: [charge()], debits: [debit({ occurredAt: '2026-12-10T15:00:00.000Z' })], banks: [bank], since })
    expect(res.get(1)).toHaveLength(1)
  })

  it('a debit before the charge (another account of the same amount) does not prove it; a few minutes of clock skew does', () => {
    const hourBefore = metaNotLanded({ charges: [charge()], debits: [debit({ occurredAt: '2026-12-12T14:20:00.000Z' })], banks: [bank], since })
    expect(hourBefore.get(1)).toHaveLength(1)
    const skew = metaNotLanded({ charges: [charge()], debits: [debit({ occurredAt: '2026-12-12T15:15:00.000Z' })], banks: [bank], since })
    expect(skew.size).toBe(0)
  })

  it('the closest debit after the charge proves it, leaving the later one for the next charge', () => {
    const res = metaNotLanded({
      charges: [charge({ id: 'a', amountUsd: 900 }), charge({ id: 'b', amountUsd: 900, at: '2026-12-12T16:00:00.000Z' })],
      debits: [debit({ amountUsd: 900, occurredAt: '2026-12-12T15:30:00.000Z' })], banks: [bank], since,
    })
    expect(res.get(1)?.map(c => c.id)).toEqual(['b'])
  })

  it('charges before `since` are taken as landed', () => {
    const res = metaNotLanded({ charges: [charge({ at: '2026-12-07T10:00:00.000Z' })], debits: [], banks: [bank], since })
    expect(res.size).toBe(0)
  })

  it('splits by meta line', () => {
    const res = metaNotLanded({ charges: [charge({ lineId: 1 }), charge({ lineId: 2, id: 'c2', amountUsd: 50 })], debits: [], banks: [bank], since })
    expect(res.get(1)?.[0].amountUsd).toBe(2000)
    expect(res.get(2)?.[0].amountUsd).toBe(50)
  })
})

describe('landingSince', () => {
  const now = new Date('2026-12-12T18:00:00.000Z')
  it(`goes back ${MAX_DAYS} days`, () => {
    expect(landingSince([bank], now)).toBe('2026-12-08T18:00:00.000Z')
  })
  it('or to the oldest bank reading when the PC has not pushed for longer', () => {
    expect(landingSince([bank, { at: '2026-12-05T00:00:00.000Z' }], now)).toBe('2026-12-05T00:00:00.000Z')
  })
  it(`but never more than ${MAX_LOOKBACK_DAYS} days back (a bank stopped for weeks)`, () => {
    expect(landingSince([bank, { at: '2026-11-01T00:00:00.000Z' }], now)).toBe('2026-12-02T18:00:00.000Z')
  })
  it('ignores a reading without a time', () => {
    expect(landingSince([{ at: '' }], now)).toBe('2026-12-08T18:00:00.000Z')
  })
})

describe('metaPaidByBanks', () => {
  const mokoo = { id: 'm1', at: '2026-12-12T15:00:00.000Z', amountUsd: 2003.3 }
  it('a charge a read bank already paid is found, so the Balance does not take it again', () => {
    expect([...metaPaidByBanks({ charges: [mokoo], debits: [debit({ amountUsd: 2003.3 })], banks: [bank] })]).toEqual(['m1'])
  })
  it('a charge no read bank shows stays with the Balance', () => {
    expect(metaPaidByBanks({ charges: [mokoo], debits: [debit({ amountUsd: 2000 })], banks: [bank] }).size).toBe(0)
  })
  it('a debit another line already used does not prove it again', () => {
    const d = debit({ amountUsd: 2003.3 })
    const used = new Set<AdDebit>()
    const relay = metaNotLanded({ charges: [charge({ amountUsd: 2003.3 })], debits: [d], banks: [bank], since, used })
    expect(relay.size).toBe(0)
    expect(metaPaidByBanks({ charges: [mokoo], debits: [d], banks: [bank], used }).size).toBe(0)
  })
})
