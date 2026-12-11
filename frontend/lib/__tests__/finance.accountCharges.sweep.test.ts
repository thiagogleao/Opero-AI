import { describe, expect, it } from 'vitest'
import { resolveAccountCharges, summarize, type ChargeRow, type ChargeRule, type FinanceCard } from '../finance/accountCharges'

/**
 * The December bank rows of the owner's sweep (11/12/2026), plus the November
 * rows the rules were written for, run through rules shaped like the seed.
 * Amounts, days, vendors, kinds and statuses are the real ones; people,
 * account ids, card ids and row ids are made up. Which card paid which row is
 * the sweep's evidence (cards are not stored before the backfill).
 */

const WEAR = 'user_wear', EPOCH = 'user_epoch', HIBI = 'user_hibi', SM = 'user_sm'
const BANK = { 'relay.checking': WEAR, 'epoch.revolut': EPOCH, 'relay.george': HIBI, 'relay.japao': HIBI }

// Made-up cards (ids and last 4), named by their role in the sweep. The real
// mapping lives only in the gitignored seed.
const CARD_DEFS: [role: string, last4: string, accountKey: string][] = [
  ['shopifyOut', '0001', 'relay.checking'],   // Shopify bills the owner leaves out
  ['shopCampaign', '0002', 'relay.checking'], // Shop Campaign bills (already in shopSpend)
  ['checkingA', '0003', 'relay.checking'],    // LINE, a Shopify bill, Meta
  ['domains', '0004', 'relay.checking'],
  ['klaviyo', '0005', 'relay.checking'],
  ['tiktok', '0006', 'relay.checking'],
  ['klaviyoSm', '0007', 'relay.george'],      // Secret Moan's Klaviyo
  ['supplierBot', '0008', 'relay.george'],    // supplier bot, also AI tools
  ['supplierB', '0009', 'relay.george'],      // supplier orders
  ['georgeA', '0010', 'relay.george'],
  ['georgeMeta', '0011', 'relay.george'],
  ['cloudflareSm', '0012', 'relay.japao'],    // Secret Moan's Cloudflare
  ['japaoAi', '0013', 'relay.japao'],
]
const C = Object.fromEntries(CARD_DEFS.map(([role, last4]) => [role, `fakeCard${last4}xxxxxxxxx`])) as Record<string, string>
const CARDS: FinanceCard[] = CARD_DEFS.map(([role, last4, accountKey]) => ({ cardId: C[role], last4, accountKey, nickname: '' }))

let rid = 0
const rule = (key: string, over: Partial<ChargeRule>): ChargeRule => ({
  id: ++rid, key, action: 'exclude', userId: null, extId: null, accountKey: null, cardId: null,
  match: null, amountUsd: null, occurredOn: null, category: null, note: '', ...over,
})
const WEVOLVING_ID = 'nov-wevolving'
const RULES: ChargeRule[] = [
  rule('line-hibikura', { action: 'include', userId: HIBI, accountKey: 'relay.checking', match: 'line official account', category: 'Software e assinaturas' }),
  rule('wevolving-hibikura', { action: 'include', userId: HIBI, extId: WEVOLVING_ID, accountKey: 'relay.checking' }),
  rule('afiliados-epoch', { action: 'include', userId: EPOCH, accountKey: 'epoch.revolut', match: 'pagamentos afiliados', category: 'Comissão de afiliados' }),
  rule('shopify-card-out', { accountKey: 'relay.checking', cardId: C.shopifyOut, match: 'shopify' }),
  rule('shopify-shop-campaign', { accountKey: 'relay.checking', cardId: C.shopCampaign, match: 'shopify' }),
  rule('card-klaviyo-sm', { accountKey: 'relay.george', cardId: C.klaviyoSm }),
  rule('cloudflare-sm', { accountKey: 'relay.japao', cardId: C.cloudflareSm, match: 'cloudflare' }),
  rule('lovable', { match: 'lovable' }),
  rule('godaddy-secretmoan', { match: 'godaddy', amountUsd: 19.06, occurredOn: '2026-11-20' }),
  rule('dropshipbot', { match: 'dropshipbot' }),
  rule('card-supplier-bot', { accountKey: 'relay.george', cardId: C.supplierBot, match: 'dropshipbot' }),
  rule('card-supplier-b', { accountKey: 'relay.george', cardId: C.supplierB }),
  rule('staubyn', { match: 'staubyn' }), rule('bylivelydog', { match: 'bylivelydog' }), rule('sculie', { match: 'sculie' }),
]

let seq = 0
type R = [key: string, day: string, usd: number, status: string, kind: string | null, category: string | null, vendor: string, type: string, card?: string | null, extId?: string]
const mk = ([accountKey, day, usd, status, kind, category, vendor, type, card = null, extId]: R): ChargeRow => ({
  source: accountKey === 'epoch.revolut' ? 'revolut' : 'relay', extId: extId ?? `row${++seq}`, accountKey, day,
  amountUsd: usd, amount: usd, counterparty: vendor, description: vendor, status, rawCategory: null, kind, category, cardId: card, type,
})

const PERSON = 'Pessoa Exemplo'
const AFFILIATE = 'Afiliado Exemplo'
const SUPPLIER = 'Fornecedor Exemplo'

const ROWS: R[] = [
  // ── EPOCH (Revolut) ──
  ['epoch.revolut', '2026-12-01', -617.31, 'completed', 'ads', 'Anúncios (Meta)', 'Facebook', 'card_payment'],
  ['epoch.revolut', '2026-12-02', -927.65, 'completed', 'ads', 'Anúncios (Meta)', 'Facebook', 'card_payment'],
  ['epoch.revolut', '2026-12-02', -7000.2, 'completed', 'supplier', 'Fornecedor', SUPPLIER, 'transfer'],
  ['epoch.revolut', '2026-12-03', -1.7, 'completed', null, null, 'HostGator', 'card_payment'],
  ['epoch.revolut', '2026-12-03', -29, 'completed', null, null, 'Chargeflow', 'card_payment'],
  ['epoch.revolut', '2026-12-03', -42.33, 'completed', 'reimbursement', 'Reembolso de despesa', `${AFFILIATE} Pagamentos Afiliados`, 'transfer'],
  ['epoch.revolut', '2026-12-03', -10, 'completed', null, null, 'Company Free plan fee', 'charge'],
  ['epoch.revolut', '2026-12-05', -0.9, 'completed', 'expense', 'Shopify e apps', 'Shopify', 'card_payment'],
  ['epoch.revolut', '2026-12-07', -39, 'completed', 'expense', 'Shopify e apps', 'Shopify', 'card_payment'],
  ['epoch.revolut', '2026-12-07', -97.5, 'completed', 'reimbursement', 'Reembolso de despesa', `${AFFILIATE} Pagamentos Afiliados`, 'transfer'],
  ['epoch.revolut', '2026-12-08', -0.89, 'completed', 'expense', 'Shopify e apps', 'Shopify', 'card_payment'],
  ['epoch.revolut', '2026-12-09', -2000.2, 'completed', 'supplier', 'Fornecedor', SUPPLIER, 'transfer'],
  ['epoch.revolut', '2026-12-10', -50, 'completed', null, null, 'Company Pro plan fee', 'charge'],
  ['epoch.revolut', '2026-12-11', -1.65, 'pending', null, null, 'HostGator', 'card_payment'],
  // ── Wear Curve (Business Checking) ──
  ['relay.checking', '2026-11-04', -5000, 'settled', 'third_party_ads', 'Anúncios para terceiros', 'Wevolving', 'card', C.shopCampaign, WEVOLVING_ID],
  ['relay.checking', '2026-11-20', -19.06, 'settled', 'expense', 'Software e assinaturas', 'GoDaddy', 'card', C.domains],
  ['relay.checking', '2026-12-01', -900, 'settled', 'internal', 'Transferência entre contas', 'To Sub', 'transfer'],
  ['relay.checking', '2026-12-01', -69.53, 'settled', 'ads', 'Anúncios (TikTok)', 'TikTok Ads', 'card', C.tiktok],
  ['relay.checking', '2026-12-02', -649.6, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopCampaign],
  ['relay.checking', '2026-12-03', -1250, 'settled', 'ads', 'Anúncios (Meta)', 'FACEBK *ABCD1234', 'card', C.checkingA],
  ['relay.checking', '2026-12-04', -4.53, 'settled', 'expense', 'Software e assinaturas', 'GoDaddy', 'card', C.domains],
  ['relay.checking', '2026-11-27', -127.71, 'settled', 'expense', 'Shopify e apps', 'SHOPIFY', 'ach'],
  ['relay.checking', '2026-12-04', 41.68, 'settled', 'payout', 'Repasse Shopify', 'SHOPIFY', 'ach'],
  ['relay.checking', '2026-12-04', -15, 'settled', 'expense', 'Shopify e apps', 'SHOPIFY', 'ach'],
  ['relay.checking', '2026-12-04', -34.92, 'settled', 'expense', 'Software e assinaturas', 'LINE OFFICIAL ACCOUNT', 'card', C.checkingA],
  // open question to the owner: which store this card's Shopify bill pays; counts by default until then
  ['relay.checking', '2026-12-05', -66.31, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.checkingA],
  ['relay.checking', '2026-12-05', -150, 'settled', 'expense', 'Software e assinaturas', 'Klaviyo', 'card', C.klaviyo],
  ['relay.checking', '2026-12-06', -652.77, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopCampaign],
  ['relay.checking', '2026-12-06', -19.99, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopifyOut],
  ['relay.checking', '2026-12-06', -69.66, 'settled', 'expense', 'Software e assinaturas', 'LINE OFFICIAL ACCOUNT', 'card', C.checkingA],
  ['relay.checking', '2026-12-07', -700, 'settled', 'expense', 'Pessoas', PERSON, 'ach'],
  ['relay.checking', '2026-12-08', 700, 'returned', 'expense', 'Pessoas', PERSON, 'ach'],
  ['relay.checking', '2026-12-08', -19.99, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopifyOut],
  ['relay.checking', '2026-12-08', -1800, 'settled', 'supplier', 'Fornecedor', SUPPLIER, 'ach'],
  ['relay.checking', '2026-12-08', -700, 'settled', 'expense', 'Pessoas', PERSON, 'ach'],
  ['relay.checking', '2026-12-09', 700, 'returned', 'expense', 'Pessoas', PERSON, 'ach'],
  ['relay.checking', '2026-12-10', -0.57, 'settled', null, null, 'DL*GoDaddycomL', 'card', C.domains],
  ['relay.checking', '2026-12-10', -520.38, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopCampaign],
  ['relay.checking', '2026-12-10', -330, 'settled', 'reimbursement', 'Reembolso de despesa', 'Empresa Exemplo LLC', 'ach'],
  ['relay.checking', '2026-12-10', -700, 'settled', 'supplier', 'Fornecedor', SUPPLIER, 'ach'],
  ['relay.checking', '2026-12-11', -19.99, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.shopifyOut],
  // ── Hibikura (GEORGE and japao) ──
  ['relay.george', '2026-12-02', -480, 'settled', 'ads', 'Anúncios (Meta)', 'FACEBK *EFGH5678', 'card', C.georgeMeta],
  ['relay.george', '2026-12-03', -313.07, 'settled', null, null, 'Google Ads', 'card', C.georgeA],
  ['relay.george', '2026-12-08', -1, 'settled', 'expense', 'Plataformas de IA', 'ElevenLabs', 'card', C.georgeA],
  ['relay.george', '2026-12-08', -1, 'settled', 'expense', 'Software e assinaturas', 'Klaviyo', 'card', C.klaviyoSm],
  ['relay.george', '2026-12-08', -189.54, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.georgeA],
  ['relay.george', '2026-12-08', -89, 'settled', 'expense', 'Plataformas de IA', 'Higgsfield', 'card', C.supplierBot],
  ['relay.george', '2026-12-11', -496.4, 'settled', 'expense', 'Shopify e apps', 'Shopify', 'card', C.georgeA],
  ['relay.japao', '2026-12-07', -5, 'settled', 'expense', 'Software e assinaturas', 'Cloudflare', 'card', C.cloudflareSm],
  ['relay.japao', '2026-12-07', -226.25, 'settled', 'supplier', 'Fornecedor', SUPPLIER, 'ach'],
  ['relay.japao', '2026-12-07', -5, 'settled', 'expense', 'Plataformas de IA', 'OpenAI', 'card', C.japaoAi],
  ['relay.japao', '2026-12-08', -2300, 'settled', 'supplier', 'Fornecedor', SUPPLIER, 'ach'],
]
const rows = ROWS.map(mk)

const DEC = { from: '2026-12-01', to: '2026-12-11' }
const ALL = { from: '2026-11-01', to: '2026-12-11' }
const run = (range = DEC, input = rows) => resolveAccountCharges(input, RULES, BANK, CARDS, range)
const byVendor = (d: ReturnType<typeof run>, vendor: string) => d.filter(x => x.row.counterparty === vendor)

describe('December sweep through the seed rules', () => {
  const dec = run()
  const sum = summarize(dec)

  it('LINE ($69.66 on 12-06 and $34.92) counts for Hibikura, from the Wear Curve bank', () => {
    const line = byVendor(dec, 'LINE OFFICIAL ACCOUNT')
    expect(line.map(x => [x.row.day, x.row.amountUsd, x.verdict, x.userId])).toEqual([
      ['2026-12-04', -34.92, 'in', HIBI],
      ['2026-12-06', -69.66, 'in', HIBI],
    ])
  })

  it('Higgsfield $89 (GEORGE, 12-08 in São Paulo, supplier-bot card) counts for Hibikura: that card is out only for dropshipbot', () => {
    expect(byVendor(dec, 'Higgsfield')).toMatchObject([{ verdict: 'in', userId: HIBI, cardLast4: '0008', row: { day: '2026-12-08' } }])
  })

  it('EPOCH: Shopify $39, Chargeflow $29, plan fees $10 + $50 and affiliates $42.33 + $97.50 are in; total 272.97 over 10 rows', () => {
    const e = sum.get(EPOCH)!
    const amounts = e.items.map(i => i.amount)
    for (const a of [39, 29, 10, 50, 42.33, 97.5]) expect(amounts).toContain(a)
    expect(e.items.filter(i => i.category === 'Comissão de afiliados').map(i => i.amount)).toEqual([42.33, 97.5])
    expect(e.total).toBe(272.97)
    expect(e.count).toBe(10)
    expect(e.checks.count).toBe(0)
  })

  it('every Facebook row is out as Meta', () => {
    const fb = dec.filter(x => /facebook|facebk/i.test(x.row.counterparty))
    expect(fb.length).toBe(4)
    expect(fb.every(x => x.verdict === 'out' && x.reason === 'meta')).toBe(true)
  })

  it('the supplier (kind supplier) is out', () => {
    const s = byVendor(dec, SUPPLIER)
    expect(s.length).toBe(6)
    expect(s.every(x => x.verdict === 'out' && x.reason === 'supplier')).toBe(true)
  })

  it('the two returned $700 ACHs are out as devolvido', () => {
    expect(byVendor(dec, PERSON).map(x => [x.verdict, x.reason])).toEqual([['out', 'devolvido'], ['out', 'devolvido']])
  })

  it('Business Checking Shopify $649.60/$652.77/$520.38 on the Shop Campaign card is out', () => {
    const big = dec.filter(x => x.row.counterparty === 'Shopify' && [-649.6, -652.77, -520.38].includes(x.row.amountUsd as number))
    expect(big.map(x => [x.verdict, x.ruleKey])).toEqual([['out', 'shopify-shop-campaign'], ['out', 'shopify-shop-campaign'], ['out', 'shopify-shop-campaign']])
  })

  it('…and the same bills without a card read are checks, not counted', () => {
    const noCard = rows.map(r => (r.accountKey === 'relay.checking' && r.counterparty === 'Shopify' && r.type === 'card' ? { ...r, cardId: null } : r))
    const d = run(DEC, noCard)
    const big = d.filter(x => x.row.counterparty === 'Shopify' && x.row.accountKey === 'relay.checking')
    expect(big.every(x => x.verdict === 'check' && x.reason === 'cartão não lido')).toBe(true)
    const w = summarize(d).get(WEAR)!
    expect(w.checks.count).toBe(7)
    expect(w.checks.total).toBe(1949.03) // 649.60 + 652.77 + 520.38 + 66.31 + 3 × 19.99
  })

  it('Shopify $19.99 ×3 on the left-out card is out', () => {
    const s = dec.filter(x => x.row.amountUsd === -19.99)
    expect(s.map(x => [x.verdict, x.ruleKey])).toEqual([['out', 'shopify-card-out'], ['out', 'shopify-card-out'], ['out', 'shopify-card-out']])
  })

  it('owner decisions: GEORGE Shopify $189.54/$496.40 and Google Ads count for Hibikura; TikTok for Wear Curve; the Wise refill is out', () => {
    expect(dec.filter(x => [-189.54, -496.4].includes(x.row.amountUsd as number)).map(x => [x.verdict, x.userId])).toEqual([['in', HIBI], ['in', HIBI]])
    expect(byVendor(dec, 'Google Ads')).toMatchObject([{ verdict: 'in', userId: HIBI }])
    expect(byVendor(dec, 'TikTok Ads')).toMatchObject([{ verdict: 'in', userId: WEAR }])
    expect(byVendor(dec, 'Empresa Exemplo LLC')).toMatchObject([{ verdict: 'out', reason: 'reimbursement' }])
  })

  it('Secret Moan things stay out: Klaviyo and Cloudflare on their cards', () => {
    expect(dec.filter(x => x.row.cardId === C.klaviyoSm)).toMatchObject([{ verdict: 'out', ruleKey: 'card-klaviyo-sm' }])
    expect(byVendor(dec, 'Cloudflare')).toMatchObject([{ verdict: 'out', ruleKey: 'cloudflare-sm' }])
  })

  it('the card-less SHOPIFY ACH debit is Shopify Payments covering a negative balance: out, already in reembolsos e chargebacks', () => {
    expect(byVendor(dec, 'SHOPIFY').map(x => [x.row.amountUsd, x.verdict, x.reason])).toEqual([[-15, 'out', 'shopify_payments']])
    expect(sum.get(WEAR)!.out).toContainEqual(expect.objectContaining({ reason: 'shopify_payments', count: 1, total: 15 }))
  })

  it('account totals for December', () => {
    expect(sum.get(WEAR)!.total).toBe(290.94)   // TikTok 69.53 + GoDaddy 4.53 + 0.57 + Shopify 66.31 + Klaviyo 150
    expect(sum.get(HIBI)!.total).toBe(1198.59)  // LINE 104.58 + Google Ads 313.07 + ElevenLabs 1 + Shopify 685.94 + Higgsfield 89 + OpenAI 5
    expect(sum.get(SM)).toBeUndefined()
  })
})

describe('November rows (after the backfill)', () => {
  const all = run(ALL)
  it('GoDaddy $19.06 of 2026-11-20 is out (secretmoan.com); GoDaddy $4.53 stays in', () => {
    expect(all.filter(x => x.row.counterparty === 'GoDaddy').map(x => [x.row.amountUsd, x.verdict, x.ruleKey])).toEqual([
      [-19.06, 'out', 'godaddy-secretmoan'],
      [-4.53, 'in', null],
    ])
  })
  it('Wevolving $5,000 on 2026-11-04 counts for Hibikura (the Shop Campaign card is out only for Shopify)', () => {
    expect(byVendor(all, 'Wevolving')).toMatchObject([{ verdict: 'in', userId: HIBI, ruleKey: 'wevolving-hibikura', row: { day: '2026-11-04' } }])
  })
  it('the November SHOPIFY ACH pull ($127.71) is out like the December one', () => {
    expect(byVendor(all, 'SHOPIFY').map(x => [x.row.day, x.verdict, x.reason])).toEqual([
      ['2026-11-27', 'out', 'shopify_payments'], ['2026-12-04', 'out', 'shopify_payments'],
    ])
  })
  it('a December window leaves November out', () => {
    expect(byVendor(run(), 'Wevolving')).toEqual([])
  })
})
