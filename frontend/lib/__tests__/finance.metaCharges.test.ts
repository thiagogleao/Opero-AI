import { describe, expect, it } from 'vitest'
import { badProof, parseBillingCharges } from '../finance/meta'

const charge = (time: string, extra: unknown) => ({ event_type: 'ad_account_billing_charge', event_time: time, extra_data: typeof extra === 'string' ? extra : JSON.stringify(extra) })

describe('parseBillingCharges (Meta activity log)', () => {
  it('reads the billing charges in the minor unit, with their transaction id', () => {
    const r = parseBillingCharges('act_1', [
      charge('2026-12-11T02:49:46+0000', { currency: 'USD', new_value: 200144, transaction_id: 't-1', action: 67, type: 'payment_amount' }),
      { event_type: 'create_ad', event_time: '2026-12-11T03:00:00+0000', extra_data: '{}' },
      charge('2026-12-05T09:13:56+0000', { currency: 'USD', new_value: 35816, transaction_id: 't-2', type: 'payment_amount' }),
    ])
    expect(r).toEqual([
      { id: 't-1', accountId: 'act_1', at: '2026-12-11T02:49:46.000Z', currency: 'USD', amount: 2001.44 },
      { id: 't-2', accountId: 'act_1', at: '2026-12-05T09:13:56.000Z', currency: 'USD', amount: 358.16 },
    ])
  })
  it('whole-unit currencies are not divided', () => {
    expect(parseBillingCharges('act_2', [charge('2026-12-10T00:00:00+0000', { currency: 'JPY', new_value: 30000, transaction_id: 'j' })])[0].amount).toBe(30000)
  })
  it('skips shapes it does not know instead of guessing', () => {
    expect(parseBillingCharges('act_1', [
      charge('2026-12-10T00:00:00+0000', 'not json'),
      charge('2026-12-10T00:00:00+0000', { currency: 'USD', new_value: 'x' }),
      charge('2026-12-10T00:00:00+0000', { new_value: 100 }),
      charge('2026-12-10T00:00:00+0000', { currency: 'USD', new_value: 0 }),
      charge('2026-12-10T00:00:00+0000', { currency: 'USD', new_value: 100, type: 'spend_cap' }),
      { event_type: 'ad_account_billing_charge', extra_data: '{"currency":"USD","new_value":100}' },
    ])).toEqual([])
  })
  it('a charge without a transaction id still gets a stable id', () => {
    expect(parseBillingCharges('act_1', [charge('2026-12-10T00:00:00+0000', { currency: 'USD', new_value: 100 })])[0].id).toBe('act_1@2026-12-10T00:00:00+0000')
  })
})

describe('badProof (a token of another Meta app than the signing secret)', () => {
  it('only the signature error retries unsigned', () => {
    expect(badProof({ code: 100, message: 'Invalid appsecret_proof provided in the API argument' })).toBe(true)
    expect(badProof({ code: 100, message: 'Unsupported get request. Object with ID does not exist' })).toBe(false)
    expect(badProof({ code: 190, message: 'Error validating access token' })).toBe(false)
    expect(badProof(undefined)).toBe(false)
  })
})
