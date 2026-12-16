import { describe, expect, it } from 'vitest'
import { pendingSupplierPayments, type BankSupplierPayment, type BoxStatements } from '../finance/supplierPaid'

const now = new Date('2026-12-11T18:00:00Z')
const pay = (over: Partial<BankSupplierPayment> = {}): BankSupplierPayment => ({
  id: '1', accountKey: 'bank.a', occurredAt: '2026-12-11T14:46:00Z', amountUsd: 900, status: 'settled', counterparty: 'supplier co', ...over,
})
const readAt = new Map([['bank.a', '2026-12-11T17:34:00Z']])
// three stores, all with a statement this morning, before the payment
const morning: BoxStatements = { latestAt: ['2026-12-11T10:38:00Z', '2026-12-11T07:51:00Z', '2026-12-11T06:56:00Z'], inferred: [] }
const run = (payments: BankSupplierPayment[], statements: BoxStatements = morning, r = readAt, at = now) =>
  pendingSupplierPayments({ payments, readAt: r, statements, now: at }).map(p => `${p.id}:${p.amountUsd}`)
const shown = (from: string, at: string, amount: number) => ({ from, at, amount })

describe('pendingSupplierPayments', () => {
  it('a payment no statement shows yet lowers the debt', () => {
    expect(run([pay()])).toEqual(['1:900'])
  })

  it('stops once every store still getting statements has had one after it', () => {
    expect(run([pay()], { ...morning, latestAt: ['2026-12-11T15:00:00Z', '2026-12-11T16:00:00Z', '2026-12-11T17:00:00Z'] })).toEqual([])
  })

  it('keeps counting while one store has not reported since', () => {
    expect(run([pay()], { ...morning, latestAt: ['2026-12-11T15:00:00Z', '2026-12-11T07:51:00Z'] })).toEqual(['1:900'])
  })

  it('a store with no statement for days is not waited for', () => {
    expect(run([pay()], { ...morning, latestAt: ['2026-12-11T15:00:00Z', '2026-12-01T07:51:00Z'] })).toEqual([])
  })

  it('before that, a statement showing it by amount stops it', () => {
    expect(run([pay()], { ...morning, inferred: [shown('2026-12-11T10:38:00Z', '2026-12-11T16:00:00Z', 900)] })).toEqual([])
  })

  it("one store's statement does not cancel what was paid for another (matching is by amount)", () => {
    const a = pay({ id: 'a', occurredAt: '2026-12-11T14:00:00Z', amountUsd: 1000 })
    const b = pay({ id: 'b', occurredAt: '2026-12-11T15:00:00Z', amountUsd: 500 })
    // only $500 shows, in a window holding both: what is left of the oldest and all of the newer stay pending
    expect(run([a, b], { ...morning, inferred: [shown('2026-12-11T10:38:00Z', '2026-12-11T16:00:00Z', 500)] })).toEqual(['a:500', 'b:500'])
  })

  it('a statement only matches payments inside its window', () => {
    // window ended before the payment
    expect(run([pay()], { ...morning, inferred: [shown('2026-12-10T10:00:00Z', '2026-12-11T10:38:00Z', 900)] })).toEqual(['1:900'])
    // window began at the payment's moment: the payment was before it
    expect(run([pay({ occurredAt: '2026-12-11T10:38:00Z' })], { latestAt: ['2026-12-11T09:00:00Z'], inferred: [shown('2026-12-11T10:38:00Z', '2026-12-11T16:00:00Z', 900)] })).toEqual(['1:900'])
    // a window that ends exactly on it holds it
    expect(run([pay({ occurredAt: '2026-12-11T16:00:00Z' })], { latestAt: ['2026-12-11T09:00:00Z'], inferred: [shown('2026-12-11T10:38:00Z', '2026-12-11T16:00:00Z', 900)] })).toEqual([])
  })

  it('only money already in the balance being counted', () => {
    expect(run([pay({ status: 'pending' })])).toEqual([])
    expect(run([pay({ status: null })])).toEqual([])
    expect(run([pay({ status: 'COMPLETED' })])).toEqual(['1:900'])
    // after the account's balance was read
    expect(run([pay({ occurredAt: '2026-12-11T17:40:00Z' })])).toEqual([])
    // an account with no good reading
    expect(run([pay({ accountKey: 'bank.b' })])).toEqual([])
  })

  it('ignores old payments, refunds and empty amounts', () => {
    expect(run([pay({ occurredAt: '2026-11-30T12:00:00Z' })], { latestAt: ['2026-11-29T12:00:00Z'], inferred: [] })).toEqual([])
    expect(run([pay({ amountUsd: 0 }), pay({ id: '2', amountUsd: -50 })])).toEqual([])
  })

  it('a box with no statement has no debt to lower', () => {
    expect(run([pay()], { latestAt: [], inferred: [] })).toEqual([])
  })

  it('a pending payment counts when its bank already took it out of the balance (Revolut)', () => {
    expect(run([pay({ status: 'pending', counted: true })])).toEqual(['1:900'])
  })

  it('a pending payment the balance still holds (Relay) does not', () => {
    expect(run([pay({ status: 'pending', counted: false })])).toEqual([])
    expect(run([pay({ status: 'pending' })])).toEqual([])
  })

  it('a pending payment the next statement already shows is not taken twice', () => {
    const p = pay({ status: 'pending', counted: true, occurredAt: '2026-12-11T14:00:00Z', amountUsd: 3000 })
    expect(run([p], { ...morning, inferred: [shown('2026-12-11T10:38:00Z', '2026-12-11T16:00:00Z', 3000)] })).toEqual([])
  })
})
