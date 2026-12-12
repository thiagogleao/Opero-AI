import { describe, expect, it } from 'vitest'
import {
  CAT, builtinClassify, categoryGroup, classifyOne, conversionKey, conversionLoss, counterpartyLabel, countable,
  isTransferMark, leftSource, leftSourceBalance, matchTransfers, operationFromAccountKey, pairWithdrawals, parseTxInput, pendingTransfers,
  type CategoryRule, type ClassifiableTx, type IncomingTransfer, type OutgoingTransfer, type TransferLeg,
} from '../finance/categories'

// Every name below is made up: the real accounts and people live in the database seed.
const tx = (p: Partial<ClassifiableTx>): ClassifiableTx => ({
  source: 'relay', accountKey: 'relay.checking', amount: -10, counterparty: '', description: '', mcc: null, rawCategory: null, ...p,
})
const RULES: CategoryRule[] = [
  { match: 'acme holdings', category: 'Conta do dono', kind: 'owner_account', operationKey: 'wise' },
  { match: 'partner savings', category: 'Conta do sócio', kind: 'partner_account', operationKey: null },
  { match: 'to subaccount', category: 'Subconta', kind: 'own_account', operationKey: null },
  { match: 'blue tiger digital', category: 'Conta do dono', kind: 'own_account', operationKey: 'airwallex' },
  { match: 'jane roe', category: 'Prestadores', kind: 'expense', operationKey: 'relay' },
  { match: 'globex ads', category: CAT.thirdPartyAds, kind: 'third_party_ads', operationKey: null },
  { match: 'facebk *special', category: 'Teste', kind: 'expense', operationKey: null },
]
const SHARES: Record<string, number> = { relay: 0.5, epoch: 0.5, mokoo: 0.5, wise: 1, airwallex: 1 }
const shareOf = (op: string | null) => (op ? SHARES[op] ?? 1 : 1)

describe('built-in classification', () => {
  it('Meta on the Airwallex card is ads for other companies; elsewhere the operation’s own ads', () => {
    expect(builtinClassify(tx({ source: 'airwallex_card', accountKey: 'airwallex.main', counterparty: 'FACEBK *VGPEFD2NT4', mcc: '7311' })))
      .toMatchObject({ kind: 'third_party_ads', category: 'Anúncios para terceiros' })
    expect(builtinClassify(tx({ counterparty: 'FACEBK *ABC123' }))).toMatchObject({ kind: 'ads', category: 'Anúncios (Meta)' })
    expect(builtinClassify(tx({ description: 'TIKTOK ADS 12345' }))).toMatchObject({ kind: 'ads', category: 'Anúncios (TikTok)' })
  })

  it('reads a transfer reference only for Shopify payouts', () => {
    // a reimbursement whose reference says "tiktok" is not TikTok ads
    expect(builtinClassify(tx({ source: 'wise', accountKey: 'wise.business', amount: 300, description: 'Received money from SOME LLC with reference tiktok' }))).toBeNull()
    expect(builtinClassify(tx({ amount: 812.4, description: 'SHOPIFY ACH CREDIT' }))).toMatchObject({ kind: 'payout' })
    expect(builtinClassify(tx({ source: 'revolut', accountKey: 'epoch.revolut', amount: 50, description: 'Payment from Shopify' }))).toMatchObject({ kind: 'payout' })
  })

  it('Shopify debits are Shopify e apps; a Shopify refund on the card stays in that category', () => {
    expect(builtinClassify(tx({ source: 'airwallex_card', counterparty: 'SHOPIFY* 611624486', mcc: '5734' }))).toMatchObject({ kind: 'expense', category: 'Shopify e apps' })
    expect(builtinClassify(tx({ source: 'airwallex_card', amount: 43.99, counterparty: 'SHOPIFY* 625622346' }))).toMatchObject({ kind: 'expense', category: 'Shopify e apps' })
  })

  it('AI tools and software by vendor name', () => {
    expect(builtinClassify(tx({ counterparty: 'HIGGSFIELD AI' }))?.category).toBe('Plataformas de IA')
    expect(builtinClassify(tx({ counterparty: 'OPENAI *CHATGPT SUBSCR' }))?.category).toBe('Plataformas de IA')
    expect(builtinClassify(tx({ counterparty: 'CLAUDE.AI SUBSCRIPTION' }))?.category).toBe('Plataformas de IA')
    expect(builtinClassify(tx({ counterparty: 'MANYCHAT.COM' }))?.category).toBe('Software e assinaturas')
    expect(builtinClassify(tx({ counterparty: 'Google GOOGLE*ONE 05M' }))?.category).toBe('Software e assinaturas')
    expect(builtinClassify(tx({ counterparty: 'HOSTINGER* HOSTINGER.C' }))?.category).toBe('Software e assinaturas')
    // word bounded: "online" is not LINE
    expect(builtinClassify(tx({ counterparty: 'ONLINE STORE XYZ' }))).toBeNull()
  })

  it('personal card spending by MCC, only on the card', () => {
    const card = (counterparty: string, mcc: string) => builtinClassify(tx({ source: 'airwallex_card', accountKey: 'airwallex.main', counterparty, mcc }))
    expect(card('SOME BURGER PLACE', '5812')?.category).toBe('Restaurantes e bares')
    expect(card('CORNER PHARMACY', '5912')?.category).toBe('Farmácia')
    expect(card('DUTY FREE', '5309')?.category).toBe('Free shop')
    expect(card('A GYM', '7997')?.category).toBe('Academia e esporte')
    expect(card('UNKNOWN', '7311')).toBeNull()
    expect(builtinClassify(tx({ counterparty: 'SOME BURGER PLACE', mcc: '5812' }))).toBeNull()
    expect(categoryGroup('Restaurantes e bares')).toBe('Pessoal')
    expect(categoryGroup('Plataformas de IA')).toBe('Empresa')
  })

  it('delivery apps by name, whatever the MCC', () => {
    expect(builtinClassify(tx({ source: 'airwallex_card', counterparty: 'IFD*SOME BAR LTDA', mcc: '5812' }))?.category).toBe('Delivery')
    expect(builtinClassify(tx({ source: 'airwallex_card', counterparty: '99Food *99Food', mcc: '8999' }))?.category).toBe('Delivery')
  })

  it('bank mechanics: conversions are internal, fees are fx, a coffee is not a fee', () => {
    expect(builtinClassify(tx({ source: 'airwallex', accountKey: 'airwallex.main', amount: -23472.75, rawCategory: 'CONVERSION_SELL' }))).toMatchObject({ kind: 'internal', category: CAT.conversion })
    expect(builtinClassify(tx({ source: 'airwallex', accountKey: 'airwallex.main', amount: 2978.98, rawCategory: 'CONVERSION_BUY' }))).toMatchObject({ kind: 'internal' })
    expect(builtinClassify(tx({ source: 'wise', amount: -100, description: 'Converted 100.00 USD to 92.00 EUR', rawCategory: 'CONVERSION' }))).toMatchObject({ kind: 'internal' })
    expect(builtinClassify(tx({ source: 'airwallex', amount: -70.33, rawCategory: 'FEE', description: 'Deposit to account 1' }))).toMatchObject({ kind: 'fx', category: 'Câmbio e taxas' })
    expect(builtinClassify(tx({ source: 'airwallex_card', counterparty: 'GOT COFFEE', mcc: '5812' }))?.kind).toBe('expense')
  })
})

describe('rules from the database', () => {
  it('an owner rule beats the built-ins and may move the row to an operation', () => {
    expect(classifyOne(tx({ source: 'wise', accountKey: 'wise.business', counterparty: 'Jane Roe' }), RULES, shareOf))
      .toMatchObject({ kind: 'expense', category: 'Prestadores', operationKey: 'relay', by: 'rule' })
    // the longest match wins: a specific Facebook rule over the built-in
    expect(classifyOne(tx({ counterparty: 'FACEBK *SPECIAL' }), RULES, shareOf)).toMatchObject({ category: 'Teste' })
    expect(classifyOne(tx({ source: 'wise', accountKey: 'wise.business', amount: 680, counterparty: 'GLOBEX ADS INC' }), RULES, shareOf))
      .toMatchObject({ kind: 'third_party_ads' })
  })

  it('a transfer to the owner from a shared account waits for pairing; from his own account it is internal', () => {
    const r = classifyOne(tx({ amount: -330, description: 'ACH to ACME HOLDINGS LLC' }), RULES, shareOf)
    expect(isTransferMark(r) && r).toEqual({ transfer: 'owner', toOperation: 'wise' })
    expect(classifyOne(tx({ source: 'revolut', accountKey: 'epoch.revolut', amount: -3000, counterparty: 'Partner Savings' }), RULES, shareOf))
      .toEqual({ transfer: 'partner', toOperation: null })
    expect(classifyOne(tx({ source: 'wise', accountKey: 'wise.business', amount: -3000, counterparty: 'BLUE TIGER DIGITAL LIMITED' }), RULES, shareOf))
      .toMatchObject({ kind: 'internal', category: CAT.transfer })
    expect(classifyOne(tx({ amount: -500, description: 'To Subaccount' }), RULES, shareOf)).toMatchObject({ kind: 'internal' })
    // money arriving from the owner's company is a transfer, not income
    expect(classifyOne(tx({ source: 'wise', accountKey: 'wise.business', amount: 330, counterparty: 'ACME HOLDINGS LLC' }), RULES, shareOf)).toMatchObject({ kind: 'internal' })
    // unmatched names stay open
    expect(classifyOne(tx({ source: 'wise', accountKey: 'wise.business', amount: -150, counterparty: 'Rare Vendor Ltd' }), RULES, shareOf)).toBeNull()
  })

  it('operation comes from the account key prefix', () => {
    expect(operationFromAccountKey('relay.checking')).toBe('relay')
    expect(operationFromAccountKey('epoch.revolut')).toBe('epoch')
    expect(operationFromAccountKey('wise.personal')).toBe('wise')
    expect(operationFromAccountKey('airwallex.main')).toBe('airwallex')
    expect(operationFromAccountKey('mokoo.balance')).toBe('mokoo')
    expect(operationFromAccountKey('lion.fixed')).toBeNull()
  })
})

describe('withdrawal pairing', () => {
  const leg = (id: number, at: string, amountUsd: number, target: 'owner' | 'partner', operation = 'relay'): TransferLeg => ({ id, occurredAt: at, amountUsd, operation, target })

  it('equal legs to owner and partner the same day are a withdrawal; a lone leg is a reimbursement', () => {
    const m = pairWithdrawals([
      leg(1, '2026-10-16T15:00:00Z', 15000, 'owner'),
      leg(2, '2026-10-16T15:00:30Z', 15000, 'partner'),
      leg(3, '2026-11-18T12:00:00Z', 330, 'owner'),
      leg(4, '2026-10-26T12:00:00Z', 100.95, 'partner', 'epoch'),
    ])
    expect(m.get(1)).toBe('withdrawal')
    expect(m.get(2)).toBe('withdrawal')
    expect(m.get(3)).toBe('reimbursement')
    expect(m.get(4)).toBe('reimbursement')
  })

  it('±1% and the next day still pair; 2% or two days apart do not', () => {
    expect(pairWithdrawals([leg(1, '2026-10-01T23:00:00Z', 3000, 'owner'), leg(2, '2026-10-02T13:00:00Z', 2975, 'partner')]).get(1)).toBe('withdrawal')
    expect(pairWithdrawals([leg(1, '2026-10-01T15:00:00Z', 3000, 'owner'), leg(2, '2026-10-01T15:00:00Z', 2940, 'partner')]).get(1)).toBe('reimbursement')
    expect(pairWithdrawals([leg(1, '2026-10-01T15:00:00Z', 3000, 'owner'), leg(2, '2026-10-03T15:00:00Z', 3000, 'partner')]).get(1)).toBe('reimbursement')
  })

  it('pairs only within one operation, and each partner leg once', () => {
    const cross = pairWithdrawals([leg(1, '2026-10-27T12:00:00Z', 2000, 'owner', 'epoch'), leg(2, '2026-10-27T12:00:00Z', 2000, 'partner', 'relay')])
    expect(cross.get(1)).toBe('reimbursement')
    const once = pairWithdrawals([
      leg(1, '2026-10-27T12:00:00Z', 2000, 'owner', 'epoch'),
      leg(2, '2026-10-27T12:05:00Z', 2000, 'owner', 'epoch'),
      leg(3, '2026-10-27T12:01:00Z', 2000, 'partner', 'epoch'),
    ])
    expect([once.get(1), once.get(2)].sort()).toEqual(['reimbursement', 'withdrawal'])
    expect(once.get(3)).toBe('withdrawal')
  })
})

describe('money in transit', () => {
  const now = new Date('2026-12-11T15:00:00Z')
  const out = (id: number, at: string, amountUsd: number, from = 'relay', to = 'wise'): OutgoingTransfer => ({
    id, source: from === 'epoch' ? 'revolut' : from, extId: `x${id}`, occurredAt: at, amountUsd, fromOperation: from, toOperation: to,
    counterparty: 'ACME HOLDINGS LLC', description: '',
  })
  const arr = (id: number, at: string, amountUsd: number, operation = 'wise'): IncomingTransfer => ({ id, occurredAt: at, amountUsd, operation })

  it('a transfer with no arrival yet is in transit; once it lands it is not', () => {
    const outs = [out(1, '2026-12-10T14:00:00Z', 330)]
    expect(pendingTransfers(outs, [], now).map(o => o.id)).toEqual([1])
    expect(pendingTransfers(outs, [arr(9, '2026-12-11T10:00:00Z', 330)], now)).toEqual([])
  })

  it('accepts 2% for conversion and fees, within 7 days after, into the right operation', () => {
    expect(matchTransfers([out(1, '2026-11-20T10:00:00Z', 3000, 'wise', 'airwallex')], [arr(9, '2026-11-20T12:00:00Z', 2955, 'airwallex')]).get(1)).toBe(9)
    expect(matchTransfers([out(1, '2026-11-20T10:00:00Z', 3000, 'wise', 'airwallex')], [arr(9, '2026-11-20T12:00:00Z', 2900, 'airwallex')]).size).toBe(0)
    expect(matchTransfers([out(1, '2026-11-20T10:00:00Z', 3000)], [arr(9, '2026-11-18T10:00:00Z', 3000)]).size).toBe(0)
    expect(matchTransfers([out(1, '2026-11-20T10:00:00Z', 3000)], [arr(9, '2026-11-28T10:00:00Z', 3000)]).size).toBe(0)
    expect(matchTransfers([out(1, '2026-11-20T10:00:00Z', 3000)], [arr(9, '2026-11-21T10:00:00Z', 3000, 'airwallex')]).size).toBe(0)
  })

  it('each arrival covers one transfer; the closest amount wins', () => {
    const m = matchTransfers(
      [out(1, '2026-12-08T10:00:00Z', 330), out(2, '2026-12-08T10:05:00Z', 330)],
      [arr(9, '2026-12-09T10:00:00Z', 330)])
    expect(m.size).toBe(1)
    expect(m.get(1)).toBe(9)
    expect(pendingTransfers([out(1, '2026-12-08T10:00:00Z', 330), out(2, '2026-12-08T10:05:00Z', 330)], [arr(9, '2026-12-09T10:00:00Z', 330)], now).map(o => o.id)).toEqual([2])
    const closest = matchTransfers([out(1, '2026-12-08T10:00:00Z', 1000)], [arr(8, '2026-12-08T11:00:00Z', 1015), arr(9, '2026-12-09T11:00:00Z', 1001)])
    expect(closest.get(1)).toBe(9)
  })

  it('only the last 10 days count', () => {
    expect(pendingTransfers([out(1, '2026-11-25T10:00:00Z', 500)], [], now)).toEqual([])
  })

  it('a slow older transfer keeps its own arrival; the newer one stays in transit', () => {
    const outs = [out(1, '2026-11-30T10:00:00Z', 500), out(2, '2026-12-05T10:00:00Z', 500)]
    expect(pendingTransfers(outs, [arr(9, '2026-12-05T12:00:00Z', 500)], now).map(o => o.id)).toEqual([2])
  })

  it('money must have left the source', () => {
    expect(leftSource('completed')).toBe(true)
    expect(leftSource('SETTLED')).toBe(true)
    expect(leftSource(null)).toBe(true)
    expect(leftSource('pending')).toBe(false)
    expect(leftSource('processing')).toBe(false)
  })

  it('a pending Revolut transfer is already off the Revolut balance; a pending Relay one is not', () => {
    expect(leftSourceBalance('revolut', 'pending')).toBe(true)
    expect(leftSourceBalance('revolut', 'completed')).toBe(true)
    expect(leftSourceBalance('revolut', 'declined')).toBe(false)
    expect(leftSourceBalance('relay', 'pending')).toBe(false)
    expect(leftSourceBalance('relay', 'settled')).toBe(true)
  })
})

describe('rows that count, conversions, input', () => {
  it('declined, cancelled and card holds do not count', () => {
    expect(countable({ source: 'airwallex_card', status: 'APPROVED', rawCategory: 'CLEARING' })).toBe(true)
    expect(countable({ source: 'airwallex_card', status: 'APPROVED', rawCategory: 'AUTHORIZATION' })).toBe(false)
    expect(countable({ source: 'revolut', status: 'declined', rawCategory: null })).toBe(false)
    expect(countable({ source: 'wise', status: null, rawCategory: 'TRANSFER' })).toBe(true)
  })

  it('returned, reverted and failed rows do not count; pending still does', () => {
    expect(countable({ source: 'relay', status: 'returned', rawCategory: null })).toBe(false)
    expect(countable({ source: 'relay', status: 'canceled', rawCategory: null })).toBe(false)
    expect(countable({ source: 'revolut', status: 'reverted', rawCategory: null })).toBe(false)
    expect(countable({ source: 'revolut', status: 'failed', rawCategory: null })).toBe(false)
    expect(countable({ source: 'airwallex', status: 'REJECTED', rawCategory: 'PAYOUT' })).toBe(false)
    expect(countable({ source: 'relay', status: 'pending', rawCategory: null })).toBe(true)
    expect(countable({ source: 'relay', status: 'settled', rawCategory: null })).toBe(true)
  })

  it('a Relay card hold (authorization id) does not count; its posted charge does', () => {
    expect(countable({ source: 'relay', status: 'pending', rawCategory: null, extId: 'authorization#abc-1' })).toBe(false)
    expect(countable({ source: 'relay', status: 'pending', rawCategory: null, extId: 'Authorisation#abc-2' })).toBe(false)
    expect(countable({ source: 'relay', status: 'settled', rawCategory: null, extId: '111#222' })).toBe(true)
    expect(countable({ source: 'relay', status: 'pending', rawCategory: 'authorization' })).toBe(false)
    // another source with the same id shape is not touched
    expect(countable({ source: 'wise', status: null, rawCategory: null, extId: 'authorization#x' })).toBe(true)
  })

  it('a conversion loses the difference between what was sold and what was bought', () => {
    expect(conversionKey({ source_id: 'abc-1', id: 'x' })).toBe('abc-1')
    expect(conversionKey({ referenceNumber: 'BALANCE-9' })).toBe('BALANCE-9')
    expect(conversionKey(null)).toBeNull()
    const legs = [
      { id: 1, amount: -23472.75, currency: 'HKD', amountUsd: -3001.2, occurredAt: '2026-11-20T10:00:00Z', accountKey: 'airwallex.main' },
      { id: 2, amount: 2978.98, currency: 'USD', amountUsd: 2978.98, occurredAt: '2026-11-20T10:00:00Z', accountKey: 'airwallex.main' },
    ]
    expect(conversionLoss(legs)?.loss).toBe(22.22)
    expect(conversionLoss([legs[0]])).toBeNull()
    expect(conversionLoss([legs[0], { ...legs[1], amountUsd: null }])).toBeNull()
  })

  it('parses a row, ignores unknown fields and refuses only what cannot be stored', () => {
    const ok = parseTxInput({
      source: 'airwallex_card', extId: 'abc', accountKey: 'airwallex.main', occurredAt: '2026-12-09T13:00:00-03:00',
      amount: '-13.07', currency: 'usd', counterparty: '  SOME BAR  ', mcc: 5812, extra: 'ignored',
    })
    expect(ok).toMatchObject({ amount: -13.07, currency: 'USD', counterparty: 'SOME BAR', mcc: '5812', occurredAt: '2026-12-09T16:00:00.000Z' })
    expect(ok && 'extra' in ok).toBe(false)
    expect(parseTxInput({ source: 'bank', extId: 'a', accountKey: 'x.y', occurredAt: '2026-12-01', amount: 1, currency: 'USD' })).toBeNull()
    expect(parseTxInput({ source: 'wise', extId: '', accountKey: 'wise.business', occurredAt: '2026-12-01', amount: 1, currency: 'USD' })).toBeNull()
    expect(parseTxInput({ source: 'wise', extId: 'a', accountKey: 'Wise Business', occurredAt: '2026-12-01', amount: 1, currency: 'USD' })).toBeNull()
    expect(parseTxInput({ source: 'wise', extId: 'a', accountKey: 'wise.business', occurredAt: 'ontem', amount: 1, currency: 'USD' })).toBeNull()
    expect(parseTxInput({ source: 'wise', extId: 'a', accountKey: 'wise.business', occurredAt: '2026-12-01', amount: 'x', currency: 'USD' })).toBeNull()
    expect(parseTxInput('nope')).toBeNull()
    const big = parseTxInput({ source: 'wise', extId: 'a', accountKey: 'wise.business', occurredAt: '2026-12-01', amount: 1, currency: 'USD', raw: { blob: 'x'.repeat(30_000) } })
    expect(big).not.toBeNull()
    expect(big?.raw).toBeUndefined()
  })

  it('groups card charges by merchant, not by charge', () => {
    expect(counterpartyLabel('FACEBK *VGPEFD2NT4')).toBe('FACEBK')
    expect(counterpartyLabel('SHOPIFY* 611624486')).toBe('SHOPIFY')
    expect(counterpartyLabel('IFD*SOME BAR LTDA')).toBe('IFD*SOME BAR LTDA')
    expect(counterpartyLabel('', 'Sent money to Rare Vendor')).toBe('Sent money to Rare Vendor')
    expect(counterpartyLabel('', '')).toBe('(sem nome)')
  })
})
