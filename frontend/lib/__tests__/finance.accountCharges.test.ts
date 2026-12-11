import { describe, expect, it } from 'vitest'
import {
  bankLabel, bestRule, pairReturned, resolveAccountCharges, rowKey, summarize,
  type BankKeys, type ChargeRow, type ChargeRule, type FinanceCard,
} from '../finance/accountCharges'

// Made-up accounts, people and card ids; vendor names are real.
const A = 'user_alpha', B = 'user_beta', C = 'user_gamma', EMPTY = 'user_empty'
const KEYS: BankKeys = { 'relay.checking': A, 'relay.george': B, 'epoch.revolut': C }
const CARD_X = 'cardXxxxxxxxxxxxxxxx1'   // a known card
const CARD_Y = 'cardYyyyyyyyyyyyyyyy2'   // another known card
const CARDS: FinanceCard[] = [
  { cardId: CARD_X, accountKey: 'relay.checking', last4: '1111', nickname: 'X' },
  { cardId: CARD_Y, accountKey: 'relay.checking', last4: '2222', nickname: 'Y' },
]
const DEC = { from: '2026-12-01', to: '2026-12-31' }

let seq = 0
const row = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  source: 'relay', extId: `t${++seq}`, accountKey: 'relay.checking', day: '2026-12-05',
  amountUsd: -10, amount: -10, counterparty: 'Some Vendor', description: 'Some Vendor', status: 'settled',
  rawCategory: null, kind: 'expense', category: 'Software e assinaturas', cardId: null, type: 'ach', ...over,
})
let rid = 0
const rule = (over: Partial<ChargeRule>): ChargeRule => ({
  id: ++rid, key: `r${rid}`, action: 'exclude', userId: null, extId: null, accountKey: null, cardId: null,
  match: null, amountUsd: null, occurredOn: null, category: null, note: '', ...over,
})
const decide = (rows: ChargeRow[], rules: ChargeRule[] = [], range = DEC) => resolveAccountCharges(rows, rules, KEYS, CARDS, range)
const one = (r: ChargeRow, rules: ChargeRule[] = []) => {
  const d = decide([r], rules)
  expect(d).toHaveLength(1)
  return d[0]
}

describe('Meta', () => {
  it('is out even when an include rule names the row', () => {
    const r = row({ counterparty: 'FACEBK *ABC123', description: 'FACEBK *ABC123', kind: 'ads' })
    const d = one(r, [rule({ action: 'include', extId: r.extId, userId: B })])
    expect(d).toMatchObject({ verdict: 'out', reason: 'meta', userId: A })
  })
  it('is out with no kind too', () => {
    expect(one(row({ counterparty: 'Facebook', description: 'Facebook', kind: null, source: 'revolut', accountKey: 'epoch.revolut' }))).toMatchObject({ verdict: 'out', reason: 'meta' })
  })
})

describe('rule precedence', () => {
  const r = row({ counterparty: 'Shopify', description: 'Shopify', cardId: CARD_X, type: 'card', amountUsd: -19.99, day: '2026-12-06' })
  it('ext_id > card > amount/date > account+match > match', () => {
    const byMatch = rule({ action: 'include', match: 'shopify', userId: C })
    const byAccount = rule({ action: 'exclude', match: 'shopify', accountKey: 'relay.checking' })
    const byAmount = rule({ action: 'include', match: 'shopify', amountUsd: 19.99, occurredOn: '2026-12-06', userId: B })
    const byCard = rule({ action: 'exclude', cardId: CARD_X })
    const byExt = rule({ action: 'include', extId: r.extId, userId: C })
    expect(bestRule(r, [byMatch])?.id).toBe(byMatch.id)
    expect(bestRule(r, [byMatch, byAccount])?.id).toBe(byAccount.id)
    expect(bestRule(r, [byMatch, byAccount, byAmount])?.id).toBe(byAmount.id)
    expect(bestRule(r, [byMatch, byAccount, byAmount, byCard])?.id).toBe(byCard.id)
    expect(bestRule(r, [byMatch, byAccount, byAmount, byCard, byExt])?.id).toBe(byExt.id)
    expect(one(r, [byMatch, byAccount, byAmount, byCard, byExt])).toMatchObject({ verdict: 'in', userId: C, reason: 'regra', ruleId: byExt.id })
  })
  it('exclude wins a tie', () => {
    const inc = rule({ action: 'include', match: 'shopify', userId: B })
    const exc = rule({ action: 'exclude', match: 'shopify' })
    expect(bestRule(r, [inc, exc])?.action).toBe('exclude')
    expect(one(r, [inc, exc])).toMatchObject({ verdict: 'out', reason: 'regra' })
  })
  it('a rule only applies when every filter holds', () => {
    const wrongCard = rule({ action: 'exclude', cardId: CARD_Y, match: 'shopify' })
    const wrongDay = rule({ action: 'exclude', match: 'shopify', amountUsd: 19.99, occurredOn: '2026-12-07' })
    const wrongAmount = rule({ action: 'exclude', match: 'shopify', amountUsd: 20 })
    expect(bestRule(r, [wrongCard, wrongDay, wrongAmount])).toBeNull()
  })
  it('matches the amount on its absolute value', () => {
    expect(bestRule(r, [rule({ amountUsd: 19.99 })])).not.toBeNull()
  })
})

describe('returned debits', () => {
  const person = 'Pessoa Exemplo'
  const pay = (day: string, amt: number, status = 'settled') => row({ counterparty: person, description: person, kind: 'expense', category: 'Pessoas', day, amountUsd: amt, amount: amt, status })
  it('two −700/+700 pairs are both out', () => {
    const rows = [pay('2026-12-07', -700), pay('2026-12-08', 700, 'returned'), pay('2026-12-08', -700), pay('2026-12-09', 700, 'returned')]
    expect(pairReturned(rows).size).toBe(4)
    const d = decide(rows)
    expect(d).toHaveLength(2)
    expect(d.every(x => x.verdict === 'out' && x.reason === 'devolvido')).toBe(true)
  })
  it('an unmatched credit cancels nothing', () => {
    const rows = [pay('2026-12-07', -700), pay('2026-12-08', 500, 'returned')]
    expect(decide(rows)).toMatchObject([{ verdict: 'in', reason: 'padrão' }])
  })
  it('a credit more than 10 days later does not pair; one before the debit neither', () => {
    expect(decide([pay('2026-12-01', -700), pay('2026-12-12', 700, 'returned')])).toMatchObject([{ verdict: 'in' }])
    expect(decide([pay('2026-12-05', -700), pay('2026-12-04', 700, 'returned')])).toMatchObject([{ verdict: 'in' }])
  })
  it('pairs one to one: one credit, two debits → one stays in', () => {
    const rows = [pay('2026-12-07', -700), pay('2026-12-08', -700), pay('2026-12-09', 700, 'returned')]
    const d = decide(rows)
    expect(d.map(x => x.reason).sort()).toEqual(['devolvido', 'padrão'])
    expect(d.find(x => x.reason === 'devolvido')?.row.day).toBe('2026-12-07')
  })
  it('the credit read past the window still cancels a debit inside it', () => {
    const rows = [pay('2026-12-30', -700), pay('2027-01-02', 700, 'returned')]
    expect(decide(rows)).toMatchObject([{ verdict: 'out', reason: 'devolvido' }])
  })
  it('a window that starts between a returned debit and its credit keeps the real payment (the loader reads days before `from`)', () => {
    // 12-07 came back on 12-09; 12-08 is a real payment
    const rows = [pay('2026-12-07', -700), pay('2026-12-08', -700), pay('2026-12-09', 700, 'returned')]
    const full = decide(rows, [], { from: '2026-12-01', to: '2026-12-11' })
    expect(full.map(x => [x.row.day, x.reason])).toEqual([['2026-12-07', 'devolvido'], ['2026-12-08', 'padrão']])
    const late = decide(rows, [], { from: '2026-12-08', to: '2026-12-11' })
    expect(late.map(x => [x.row.day, x.verdict, x.reason])).toEqual([['2026-12-08', 'in', 'padrão']])
    expect(summarize(late).get(A)!.total).toBe(700)
  })
})

describe('Shopify Payments pulls', () => {
  it('a Shopify debit on the payout rails (Relay ACH, Revolut transfer/topup) is out: refunds and chargebacks are in the engine already', () => {
    expect(one(row({ counterparty: 'SHOPIFY', description: 'SHOPIFY', type: 'ach', amountUsd: -15, amount: -15 })))
      .toMatchObject({ verdict: 'out', reason: 'shopify_payments', userId: A })
    expect(one(row({ source: 'revolut', accountKey: 'epoch.revolut', counterparty: 'Shopify - TRANSFER', description: 'To Shopify', type: 'transfer' })))
      .toMatchObject({ verdict: 'out', reason: 'shopify_payments', userId: C })
  })
  it('cannot be overridden by an include rule', () => {
    const r = row({ counterparty: 'SHOPIFY', description: 'SHOPIFY', type: 'ach' })
    expect(one(r, [rule({ action: 'include', extId: r.extId, userId: B })])).toMatchObject({ verdict: 'out', reason: 'shopify_payments' })
  })
  it('a Shopify bill on a card is not a pull', () => {
    expect(one(row({ counterparty: 'Shopify', description: 'Shopify', type: 'card', cardId: CARD_X }))).toMatchObject({ verdict: 'in', reason: 'padrão' })
    expect(one(row({ source: 'revolut', accountKey: 'epoch.revolut', counterparty: 'Shopify', description: 'Shopify', type: 'card_payment' }))).toMatchObject({ verdict: 'in' })
  })
})

describe('countable', () => {
  it('drops declined, reverted and holds, keeps pending', () => {
    const rows = [
      row({ status: 'declined' }), row({ status: 'reverted', source: 'revolut', accountKey: 'epoch.revolut' }),
      row({ extId: 'authorization#123' }), row({ rawCategory: 'authorization' }),
      row({ status: 'pending', source: 'revolut', accountKey: 'epoch.revolut', kind: null }),
    ]
    const d = decide(rows)
    expect(d).toHaveLength(1)
    expect(d[0]).toMatchObject({ verdict: 'in', userId: C })
  })
})

describe('defaults by kind', () => {
  it.each(['supplier', 'internal', 'payout', 'withdrawal', 'reimbursement', 'third_party_ads'])('%s is out', kind => {
    expect(one(row({ kind }))).toMatchObject({ verdict: 'out', reason: kind, userId: A })
  })
  it.each([['expense'], ['fx'], [null], ['ads']])('%s is in (non-Meta ads count)', kind => {
    const r = row({ kind, counterparty: kind === 'ads' ? 'TikTok Ads' : 'Some Vendor' })
    expect(one(r)).toMatchObject({ verdict: 'in', reason: 'padrão', userId: A })
  })
})

describe('owners', () => {
  it('drops a row on a bank account nobody owns', () => {
    expect(decide([row({ accountKey: 'relay.unowned' })])).toEqual([])
  })
  it('an account with no bank gets an empty list', () => {
    const s = summarize(decide([row(), row({ accountKey: 'relay.george' })]))
    expect(s.get(EMPTY)).toBeUndefined()
    expect([...s.keys()].sort()).toEqual([A, B])
  })
  it('an include rule routes a row to another account (LINE)', () => {
    const r = row({ counterparty: 'LINE OFFICIAL ACCOUNT', description: 'LINE OFFICIAL ACCOUNT', type: 'card', cardId: CARD_Y })
    const d = one(r, [rule({ action: 'include', userId: B, accountKey: 'relay.checking', match: 'line official account', category: 'Software e assinaturas' })])
    expect(d).toMatchObject({ verdict: 'in', userId: B, reason: 'regra', category: 'Software e assinaturas', cardLast4: '2222' })
  })
  it('an include by ext_id overrides third_party_ads (agency)', () => {
    const r = row({ counterparty: 'Wevolving', description: 'Wevolving', kind: 'third_party_ads', amountUsd: -5000, day: '2026-11-04' })
    const d = resolveAccountCharges([r], [rule({ action: 'include', userId: B, extId: r.extId, accountKey: 'relay.checking' })], KEYS, CARDS, { from: '2026-11-01', to: '2026-11-30' })
    expect(d).toMatchObject([{ verdict: 'in', userId: B, reason: 'regra' }])
  })
  it('an include rule without a target uses the bank owner', () => {
    expect(one(row({ kind: 'reimbursement' }), [rule({ action: 'include', match: 'some vendor' })])).toMatchObject({ verdict: 'in', userId: A })
  })
})

describe('card guard', () => {
  const shopifyRule = rule({ action: 'exclude', accountKey: 'relay.checking', cardId: CARD_X, match: 'shopify' })
  const shop = (over: Partial<ChargeRow>) => row({ counterparty: 'Shopify', description: 'Shopify', type: 'card', amountUsd: -649.6, ...over })
  it('a relay card row with no card, where a card rule could apply, is a check', () => {
    expect(one(shop({ cardId: null }), [shopifyRule])).toMatchObject({ verdict: 'check', reason: 'cartão não lido', userId: A })
  })
  it('the same row on the known card is out by the rule; on another known card it is in', () => {
    expect(one(shop({ cardId: CARD_X }), [shopifyRule])).toMatchObject({ verdict: 'out', reason: 'regra' })
    expect(one(shop({ cardId: CARD_Y }), [shopifyRule])).toMatchObject({ verdict: 'in', reason: 'padrão', cardLast4: '2222' })
  })
  it('an unknown card is a check', () => {
    expect(one(row({ type: 'card', cardId: 'cardZzzzzzzzzzzzzzzz9' }))).toMatchObject({ verdict: 'check', reason: 'cartão desconhecido' })
  })
  it('an ACH row has no guard', () => {
    // (a Shopify ACH debit is a Shopify Payments pull, out before any guard; see below)
    const klaviyoRule = rule({ action: 'exclude', accountKey: 'relay.checking', cardId: CARD_X, match: 'klaviyo' })
    expect(one(row({ counterparty: 'Klaviyo', description: 'Klaviyo', type: 'ach', cardId: null }), [klaviyoRule])).toMatchObject({ verdict: 'in', reason: 'padrão' })
    expect(one(shop({ type: 'ach', cardId: null }), [shopifyRule])).toMatchObject({ verdict: 'out', reason: 'shopify_payments' })
  })
  it('a card row no card rule could touch counts without its card', () => {
    expect(one(row({ type: 'card', cardId: null, counterparty: 'GoDaddy' }), [shopifyRule])).toMatchObject({ verdict: 'in' })
  })
})

describe('values and window', () => {
  it('a row with no dollar value is a check, never 0', () => {
    const d = one(row({ amountUsd: null, amount: -1500 }))
    expect(d).toMatchObject({ verdict: 'check', reason: 'sem valor em US$' })
    const s = summarize([d]).get(A)!
    expect(s.total).toBe(0)
    expect(s.checks).toMatchObject({ count: 1, total: 0 })
    expect(s.checks.rows[0].amount).toBeNull()
  })
  it('ignores money coming in', () => {
    expect(decide([row({ amountUsd: 50, amount: 50 })])).toEqual([])
  })
  it('the day window is inclusive on both ends', () => {
    const rows = [row({ day: '2026-11-30' }), row({ day: '2026-12-01' }), row({ day: '2026-12-31' }), row({ day: '2027-01-01' })]
    expect(decide(rows).map(d => d.row.day)).toEqual(['2026-12-01', '2026-12-31'])
  })
})

describe('summarize', () => {
  it('totals the list in cents, and groups what stayed out by reason', () => {
    const rows = [
      row({ amountUsd: -0.1 }), row({ amountUsd: -0.2 }),
      row({ kind: 'supplier', amountUsd: -1800 }), row({ kind: 'supplier', amountUsd: -700 }),
      row({ counterparty: 'FACEBK *X', amountUsd: -900 }),
    ]
    const s = summarize(decide(rows)).get(A)!
    expect(s.total).toBe(0.3)
    expect(s.count).toBe(2)
    expect(s.items[0]).toMatchObject({ amount: 0.1, bankLabel: 'Relay · checking', by: 'padrão' })
    expect(s.out).toEqual([
      { reason: 'supplier', label: expect.any(String), count: 2, total: 2500 },
      { reason: 'meta', label: expect.any(String), count: 1, total: 900 },
    ])
  })
  it('labels banks', () => {
    expect(bankLabel('epoch.revolut')).toBe('Revolut')
    expect(bankLabel('relay.george')).toBe('Relay · george')
    expect(rowKey({ source: 'relay', extId: '1' })).toBe('relay:1')
  })
})
