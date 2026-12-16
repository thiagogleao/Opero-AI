import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../db', () => ({ query: vi.fn(), pool: {} }))
vi.mock('../finance/core', () => ({ FinanceInputError: class FinanceInputError extends Error {} }))

import { query } from '../db'
import { supplierCredit, lastBillingAt,
  checkInvoices, inferPayments, parseMoney, parseSupplierMessages, saveSupplierInvoices, sameStatement, splitMessages,
  type ParsedInvoice, type SupplierTenant,
} from '../finance/supplier'

// Store names and Shopify handles as in the tenants table; ids are made up. Every dollar
// amount (and order number) below is made up too: the messages keep the supplier's phrasing
// and formats, and each one's own arithmetic adds up (except where a test says it must not).
const TENANTS: SupplierTenant[] = [
  { id: 'mokoo', name: 'MOKOO', domain: '6k7fjw-jt.myshopify.com' },
  { id: 'dumpling-8j', name: 'Dumpling Squishy', domain: '8jcp3a-vk.myshopify.com' },
  { id: 'dumpling-hz', name: 'Dumpling Squishy', domain: 'hzsjyp-dk.myshopify.com' },
  { id: 'squishy-world', name: 'Squishy World', domain: '7ad04d-2g.myshopify.com' },
  { id: 'epoch', name: 'EPOCH ®️', domain: 'png1yp-wb.myshopify.com' },
  { id: 'camp', name: 'CAMP HALLOW', domain: '6grccx-hc.myshopify.com' },
  { id: 'hibikura', name: 'Hibikura', domain: 'mpjmxs-uj.myshopify.com' },
  { id: 'glooty', name: 'Glooty', domain: '0j1hj0-5i.myshopify.com' },
]
const NOW = new Date('2026-12-11T12:00:00Z')

/** Messages as the supplier sends them (WhatsApp export, sender renamed). */
const wa = (stamp: string, text: string) => `[${stamp}] Fornecedor: ${text}`
const parse = (text: string) => parseSupplierMessages(text, TENANTS, NOW)
const one = (text: string): ParsedInvoice => {
  const r = parse(text)
  expect(r.unmatched).toEqual([])
  expect(r.invoices).toHaveLength(1)
  return r.invoices[0]
}

describe('parseMoney', () => {
  it('reads the formats the supplier uses', () => {
    expect(parseMoney('1,234.50')).toBe(1234.5)
    expect(parseMoney('1234.5')).toBe(1234.5)
    expect(parseMoney('3,210')).toBe(3210)
    expect(parseMoney('1870,45')).toBe(1870.45)
    expect(parseMoney('500,')).toBe(500)
    expect(parseMoney('123.456')).toBe(123.46)
    expect(parseMoney('abc')).toBeNull()
  })
})

describe('splitMessages', () => {
  it('turns the export prefix into a Brasília instant', () => {
    const [m] = splitMessages(wa('08/09/2026, 00:37:34', 'My friend, MOKOO currently needs to pay $1,234.50.'), NOW)
    expect(m.at).toBe('2026-09-08T03:37:34.000Z')
    expect(m.body).toBe('My friend, MOKOO currently needs to pay $1,234.50.')
  })

  it('keeps continuation lines in the same message and drops WhatsApp markers', () => {
    const text = [
      '‎[05/08/2026, 03:15:11] Fornecedor: My friend, regarding the 8jcp3a-vk store (Dumpling Squishy):',
      '',
      'We received 25 new orders with a total amount of $410.5. ‎<Mensagem editada>',
      '[05/08/2026, 03:20:35] Fornecedor: second message',
    ].join('\n')
    const ms = splitMessages(text, NOW)
    expect(ms).toHaveLength(2)
    expect(ms[0].body).toContain('We received 25 new orders')
    expect(ms[0].body).not.toContain('Mensagem editada')
  })

  it('splits plain pasted text at each greeting, not at blank lines, and stamps it now', () => {
    const text = [
      'My friend, we have received 47 new orders from the 8jcp3a-vk store (Dumpling Squishy), with a total amount of $1,250.4.',
      '',
      'Adding the previous unpaid balance of $3,100.2, the current total outstanding balance is: $4,350.6.',
      'Hi my friend, we currently have 13orders from MOKOO   with a total amount of $ 210.3There is also $ 1500.2 pending payment, making a total amount due of  $1710.5',
    ].join('\n')
    const ms = splitMessages(text, NOW)
    expect(ms).toHaveLength(2)
    expect(ms[0].body).toContain('$4,350.6')
    expect(ms.every(m => m.at === NOW.toISOString())).toBe(true)
  })
})

describe('parseSupplierMessages: the daily statement', () => {
  it('reads the glued MOKOO line ("$240.5There is also $ 760.2pending")', () => {
    const inv = one(wa('08/09/2026, 02:38:30', 'my friend, we currently have15orders from MOKOO   with a total amount of $240.5There is also $ 760.2pending payment, making a total amount due of  $1000.7'))
    expect(inv).toMatchObject({ label: 'MOKOO', tenantId: 'mokoo', store: 'MOKOO', newOrders: 240.5, previousDue: 760.2, totalDue: 1000.7, invoiceAt: '2026-09-08T05:38:30.000Z' })
    expect(inv.warning).toBeUndefined()
    expect(inv.raw).toContain('There is also')
  })

  it('reads an addition to the balance ("Adding Order #3001: $11.80")', () => {
    const inv = one(wa('08/09/2026, 06:11:18', 'My friend, MOKOO currently needs to pay $1,000.70. Adding Order #3001: $11.80, the current total amount due is $1,012.50.'))
    expect(inv).toMatchObject({ newOrders: 11.8, previousDue: 1000.7, totalDue: 1012.5 })
  })

  it('maps "the 8jcp3a-vk store (Dumpling Squishy)" by its domain', () => {
    const inv = one(wa('03/08/2026, 01:16:19', 'My friend, we have received 46 new orders from the 8jcp3a-vk store (Dumpling Squishy), with a total amount of $2100.4\nAdding the previous unpaid balance of $5000.3 the current total outstanding balance is: $7100.7'))
    expect(inv).toMatchObject({ tenantId: 'dumpling-8j', label: 'Dumpling Squishy (8jcp3a-vk)', store: '8jcp3a-vk store (Dumpling Squishy)', newOrders: 2100.4, previousDue: 5000.3, totalDue: 7100.7 })
  })

  it('reads "plus the previous unpaid balance … Current total amount due:" across paragraphs', () => {
    const inv = one(wa('13/09/2026, 02:16:49', [
      'My friend, the 8jcp3a-vk store (Dumpling Squishy) received 59 new orders this time. We are using a mixed shipping method and have adjusted the prices according to the group-buying discounts. 10% of the orders will be tested with a more economical shipping method.',
      '',
      'The total amount for the new orders is $1,500.20, plus the previous unpaid balance of $1,350.00.',
      '',
      'Current total amount due: $2,850.20.',
    ].join('\n')))
    expect(inv).toMatchObject({ tenantId: 'dumpling-8j', newOrders: 1500.2, previousDue: 1350, totalDue: 2850.2 })
  })

  it('reads glued text after the previous balance ("$4000.55the current")', () => {
    const inv = one(wa('08/09/2026, 00:49:50', 'My friend, the 8jcp3a-vk store (Dumpling Squishy) has received 24 new orders, and 10% of these orders have been tested with a cheaper shipping method. The prices have also been adjusted according to the lower shipping rates.\nThe total amount of the new orders is  $900.1\nAdding the previous unpaid balance of $4000.55the current total outstanding balance is $4900.65'))
    expect(inv).toMatchObject({ newOrders: 900.1, previousDue: 4000.55, totalDue: 4900.65 })
  })

  it('reads the 7ad04d-2g phrasing and the old "USD 120.45.$180.05" one', () => {
    const a = one(wa('29/07/2026, 05:20:46', 'My friend, the 7ad04d-2g store has received 18 new Dumpling Squishy orders with a total amount of $500.5 Adding the previous outstanding balance of $1500.14 the total amount due is now $2000.64'))
    expect(a).toMatchObject({ tenantId: 'squishy-world', label: 'Squishy World (7ad04d-2g)', newOrders: 500.5, previousDue: 1500.14, totalDue: 2000.64 })
    const b = one(wa('25/01/2026, 09:53:36', 'My friend, we have 7 orders from MOKOO, with a total amount of USD 120.45.$180.05 is pending payment.\nmaking a total of $300.5'))
    expect(b).toMatchObject({ newOrders: 120.45, previousDue: 180.05, totalDue: 300.5 })
  })

  it('reads amounts written "400.3 USD" and a remaining balance that is really credit', () => {
    const inv = one(wa('04/07/2026, 01:13:02', 'My friend, the MOKOO store has 19 orders with a total amount of 400.3 USD. There is a remaining balance of 150.6 USD, so the outstanding payment is 249.7 USD.'))
    expect(inv).toMatchObject({ newOrders: 400.3, previousDue: -150.6, totalDue: 249.7 })
  })

  it('reads a credit applied to the day ("remaining credit of $150.2")', () => {
    const inv = one(wa('12/06/2026, 01:07:11', 'My friend, MOKOO store processed 28 orders today, with a total amount of $600.1. You still have a remaining credit of $150.2, so the outstanding amount to be paid is $449.9.'))
    expect(inv).toMatchObject({ newOrders: 600.1, previousDue: -150.2, totalDue: 449.9 })
  })

  it('drops the operands of the supplier\'s arithmetic and keeps the result', () => {
    const inv = one(wa('05/08/2026, 03:15:11', [
      'My friend, regarding the 8jcp3a-vk store (Dumpling Squishy):',
      '',
      'We received 25 new orders with a total amount of $700.4.',
      'The store currently has a remaining balance of $300.1.',
      '',
      'After deducting the existing balance, the remaining payment due is:',
      '',
      '$700.4 - $300.1 = $400.3',
    ].join('\n')))
    expect(inv).toMatchObject({ newOrders: 700.4, previousDue: -300.1, totalDue: 400.3 })
  })

  it('counts packaging and cards as charges ("1000 blind bags: $180")', () => {
    const inv = one(wa('11/05/2026, 03:22:23', 'Hi my friend, we currently have18orders from MOKOO with a total amount of $300.5 \nThere is also $150.2 pending payment,1000 blind bags: $180 .1000 stickers cost $25.making a total amount due of $655.7'))
    expect(inv).toMatchObject({ newOrders: 505.5, previousDue: 150.2, totalDue: 655.7 })
    expect(inv.warning).toBeUndefined()
  })

  it('takes a purchase added to the balance, unit prices aside', () => {
    const inv = one(wa('17/07/2026, 08:01:55', "My friend, the cost of 1,000 customized cards is $40, and the cost of 500 World Cup clothing sets is $1.6 each, totaling $800.\nAdding MOKOO's original amount due of $700.25, the current total amount due is $1,540.25."))
    expect(inv).toMatchObject({ newOrders: 840, previousDue: 700.25, totalDue: 1540.25 })
    expect(inv.warning).toBeUndefined()
  })

  it('takes "only new orders" as the whole balance and says so', () => {
    const inv = one(wa('11/08/2026, 03:32:38', 'My friend, we have received 31 new orders from the 8jcp3a-vk store (Dumpling Squishy), with a total amount of $1200'))
    expect(inv).toMatchObject({ newOrders: 1200, previousDue: null, totalDue: 1200 })
    expect(inv.warning).toMatch(/só pedidos novos/)
  })

  it('trusts the supplier total and flags a sum that does not add up', () => {
    const inv = one(wa('25/07/2026, 03:19:43', 'Hi my friend, we currently have 31orders from 8jcp3a-vk store   with a total amount of $1500.4There is also $ 3400.7  pending payment, making a total amount due of  $34000.1'))
    expect(inv.totalDue).toBe(34000.1)
    expect(inv.warning).toMatch(/somam \$1500\.40/)
  })
})

describe('parseSupplierMessages: payments and balances', () => {
  it('a payment note: the balance after it, no new charge', () => {
    const inv = one(wa('09/06/2026, 05:08:20', 'My friend, MOKOO has paid $1,100. The previous outstanding balance was $3,500.24. After deducting this payment, the current amount due is $2,400.24.'))
    expect(inv).toMatchObject({ newOrders: 0, previousDue: 2400.24, totalDue: 2400.24 })
  })

  it('a payment that leaves credit is stored as 0 due, the credit as a negative previous balance, with a warning', () => {
    const inv = one(wa('12/06/2026, 00:13:05', 'My friend, MOKOO has paid $3,200. The total amount due is $3,050.8. After deducting the amount due, you still have a remaining credit balance of $149.2, which can be used for future orders.'))
    expect(inv).toMatchObject({ newOrders: 0, previousDue: -149.2, totalDue: 0 })
    expect(inv.warning).toMatch(/crédito de \$149\.20/)
    expect(supplierCredit(inv)).toBe(149.2)
  })

  it('a credit alone keeps its size: previous −credit, no new orders, 0 due', () => {
    const inv = one(wa('01/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $250, which can be used for future orders.'))
    expect(inv).toMatchObject({ newOrders: 0, previousDue: -250, totalDue: 0 })
    expect(supplierCredit(inv)).toBe(250)
  })

  it('supplierCredit: only a 0 due whose previous + new is negative is credit', () => {
    expect(supplierCredit({ totalDue: 0, previousDue: -710.64, newOrders: 0 })).toBe(710.64)
    expect(supplierCredit({ totalDue: 194.05, previousDue: -141.95, newOrders: 336 })).toBe(0)
    expect(supplierCredit({ totalDue: 0, previousDue: 0, newOrders: 0 })).toBe(0)
    expect(supplierCredit({ totalDue: 0, previousDue: null, newOrders: null })).toBe(0)
    expect(supplierCredit({ totalDue: 0, previousDue: -50, newOrders: null })).toBe(0)
  })

  it('a payment repeated in the same message counts once', () => {
    const inv = one(wa('12/06/2026, 00:11:05', 'My friend, MOKOO has paid $1,500. The total amount due is $2,600.8. After deducting the $1,500 payment, there is still $1,100.8 outstanding.'))
    expect(inv).toMatchObject({ newOrders: 0, previousDue: 1100.8, totalDue: 1100.8 })
    expect(inv.warning).toBeUndefined()
  })

  it('a refund deducted from the balance', () => {
    const inv = one(wa('08/09/2026, 06:42:01', 'My friend, the current outstanding balance for the 8jcp3a-vk store is $4,900.65. After deducting the $50.40 refund for Order #1234, the remaining outstanding balance is $4,850.25.'))
    expect(inv).toMatchObject({ newOrders: -50.4, previousDue: 4900.65, totalDue: 4850.25 })
  })

  it('a balance alone ("MOKOO\'s current outstanding balance is $1,013.00")', () => {
    const inv = one(wa('14/08/2026, 05:30:08', 'MOKOO’s current outstanding balance is $1,013.00.'))
    expect(inv).toMatchObject({ newOrders: null, previousDue: null, totalDue: 1013 })
  })

  it('a summary of several stores becomes one statement per store, without new orders', () => {
    const r = parse(wa('08/09/2026, 00:37:34', [
      'My friend,',
      '',
      '7ad04d-2g store outstanding balance: $2,100.20',
      '8jcp3a-vk store outstanding balance: $3,400.30',
      'Current total amount due: $5,500.50',
      'Your payment this time: $1,500.50',
      'Remaining balance after payment: $4,000.00',
    ].join('\n')))
    expect(r.unmatched).toEqual([])
    expect(r.invoices.map(i => [i.tenantId, i.totalDue, i.newOrders, i.previousDue])).toEqual([
      ['squishy-world', 2100.2, null, null],
      ['dumpling-8j', 3400.3, null, null],
    ])
  })

  it('a summary written inline', () => {
    const r = parse(wa('05/09/2026, 04:19:49', 'My friend, the outstanding balance for the 7ad04d-2g store is $2,000.20, and the outstanding balance for the 8jcp3a-vk store is $3,000.80. The total amount due for both stores is $5,001.00. You paid $4,000 this time, leaving a remaining balance of $1,001.00.'))
    expect(r.invoices.map(i => [i.tenantId, i.totalDue])).toEqual([['squishy-world', 2000.2], ['dumpling-8j', 3000.8]])
  })
})

describe('parseSupplierMessages: refunds and credits in summaries', () => {
  it('a refund credited for future orders is one refund, not the balance: left unread', () => {
    const r = parse(wa('02/09/2026, 03:00:00', 'My friend, we refunded $20 for the damaged item of the MOKOO store, which will be credited for future orders.'))
    expect(r.invoices).toEqual([])
    expect(r.unmatched.length).toBe(1)
  })

  it('a summary where one store holds credit keeps it as credit, not as a debt', () => {
    const r = parse(wa('10/09/2026, 03:00:00', 'My friend, MOKOO has a credit of $710.64. Glooty total due is $300.'))
    const mokoo = r.invoices.find(i => i.label === 'MOKOO')!
    expect(mokoo).toMatchObject({ totalDue: 0, previousDue: -710.64, newOrders: 0 })
    expect(supplierCredit(mokoo)).toBe(710.64)
    expect(r.invoices.find(i => i.label === 'Glooty')).toMatchObject({ totalDue: 300 })
  })
})

describe('parseSupplierMessages: a summary that names several stores', () => {
  it('reads each store\'s own segment as a statement, not its first amount', () => {
    const r = parse(wa('10/09/2026, 03:00:00', 'MOKOO new orders $50, previous balance $100, total due $150. Glooty new orders $20, previous $10, total $30.'))
    expect(r.unmatched).toEqual([])
    expect(r.invoices.map(i => [i.tenantId, i.newOrders, i.previousDue, i.totalDue])).toEqual([
      ['mokoo', 50, 100, 150],
      ['glooty', 20, 10, 30],
    ])
  })

  it('a one-store statement that also names a store with no amount', () => {
    const r = parse(wa('10/09/2026, 03:00:00', 'MOKOO 12 orders $300, pending $100, total due $400. Glooty ships tomorrow.'))
    expect(r.unmatched).toEqual([])
    expect(r.invoices.map(i => [i.tenantId, i.newOrders, i.previousDue, i.totalDue])).toEqual([['mokoo', 300, 100, 400]])
  })

  it('the last store stops at the end of its sentence: the closing total and payment are not its statement', () => {
    const r = parse(wa('10/09/2026, 03:00:00', 'My friend, MOKOO owes $200.50 and Glooty owes $300.25. The total for both stores is $500.75, you paid $400, so $100.75 remains.'))
    expect(r.unmatched).toEqual([])
    expect(r.invoices.map(i => [i.tenantId, i.totalDue, i.newOrders, i.previousDue])).toEqual([['mokoo', 200.5, null, null], ['glooty', 300.25, null, null]])
  })
})

describe('parseSupplierMessages: undated', () => {
  it('plain pasted text is marked undated; an export line is not', () => {
    const plain = one('My friend, MOKOO currently needs to pay $1,234.50.')
    expect(plain.undated).toBe(true)
    expect(plain.invoiceAt).toBe(NOW.toISOString())
    const dated = one(wa('08/09/2026, 00:37:34', 'My friend, MOKOO currently needs to pay $1,234.50.'))
    expect(dated.undated).toBeUndefined()
  })

  it('a plain-text summary marks every store undated', () => {
    const r = parse('My friend, the outstanding balance for the 7ad04d-2g store is $2,000.20, and the outstanding balance for the 8jcp3a-vk store is $3,000.80.')
    expect(r.invoices).toHaveLength(2)
    expect(r.invoices.every(i => i.undated === true)).toBe(true)
  })
})

describe('parseSupplierMessages: stores', () => {
  it('"Dumpling Squishy" alone is two stores: no tenant', () => {
    const inv = one(wa('15/06/2026, 03:59:29', 'Hi my friend, we currently have 48orders from dumpling squishy   with a total amount of $1200.4There is also $ 1800.7pending payment, making a total amount due of $3001.1'))
    expect(inv).toMatchObject({ tenantId: null, label: 'Dumpling Squishy', totalDue: 3001.1 })
  })

  it('EPOCH, Camp Hallow and Hibikura by name, case-insensitive', () => {
    expect(one('Hi my friend, we currently have 12 orders from EPOCH with a total amount of $320. There is also $80 pending payment, making a total amount due of $400').tenantId).toBe('epoch')
    expect(one('My friend, the current outstanding balance for Camp Hallow is $260.').tenantId).toBe('camp')
    expect(one('My friend, the total for the hibikura store is $95.').tenantId).toBe('hibikura')
  })

  it('a store that is not ours keeps its name and no tenant', () => {
    const inv = one(wa('13/02/2026, 03:41:31', 'My friend, we have 4orders from VANTA, with a total amount of USD40.1$  60.9s pending payment.\nmaking a total of $101'))
    expect(inv).toMatchObject({ tenantId: null, label: 'VANTA', newOrders: 40.1, previousDue: 60.9, totalDue: 101 })
  })
})

describe('parseSupplierMessages: what stays unmatched', () => {
  it('money with no store, the owner\'s payment notes and price lists go to unmatched; chat is ignored', () => {
    const text = [
      wa('08/09/2026, 06:40:33', 'My friend, $50.40 has been refunded for order #1234.'),
      wa('17/03/2026, 12:52:42', 'paid $900 MOKOO'),
      wa('09/09/2026, 04:33:58', "My friend, here is the list of products and costs for Mokoo’s purchase:\n\n1,500 Halloween blind boxes: $250\n1,500 Halloween cards: $50\n200 sets of Halloween outfits: 200 × $1.5 = $300\n\nTotal: $600"),
      wa('09/09/2026, 04:40:00', 'ok my friend, thank you'),
    ].join('\n')
    const r = parse(text)
    expect(r.invoices).toEqual([])
    expect(r.unmatched).toHaveLength(3)
    expect(r.unmatched[0]).toContain('#1234')
  })
})

describe('inferPayments', () => {
  const p = (at: string, totalDue: number, newOrders: number | null, previousDue: number | null) => ({ at, totalDue, newOrders, previousDue })

  it('earlier total − later previous; else via new orders; bare balances skipped', () => {
    const pts = [
      p('2026-09-01T00:00:00Z', 1000, 200, 800),
      p('2026-09-02T00:00:00Z', 700, 300, 400), // paid 600
      p('2026-09-03T00:00:00Z', 900, 900, null), // only new orders: paid the whole 700
      p('2026-09-04T00:00:00Z', 1500, null, null), // a bare balance: unknown
      p('2026-09-05T00:00:00Z', 1700, 200, 1500), // nothing paid
    ]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([
      { at: '2026-09-02T00:00:00Z', from: '2026-09-01T00:00:00Z', amount: 600 },
      { at: '2026-09-03T00:00:00Z', from: '2026-09-02T00:00:00Z', amount: 700 },
    ])
    expect(inferPayments(pts, '2026-09-02T00:00:00Z')).toEqual([{ at: '2026-09-03T00:00:00Z', from: '2026-09-02T00:00:00Z', amount: 700 }])
  })

  it('the same statement pasted twice is not a payment', () => {
    const pts = [p('2026-09-01T00:00:00Z', 1000, 200, 800), p('2026-09-01T10:00:00Z', 1000, 200, 800)]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('a payment that overshoots into credit adds up to what was paid', () => {
    // $2,500 due, $2,600 paid, then the $100 credit used on the next day's orders
    const text = [
      wa('19/08/2026, 06:34:56', 'my friend, we currently have16 orders from MOKOO   with a total amount of $ 400.2There is also $ 2099.8pending payment, making a total amount due of  $2500'),
      wa('20/08/2026, 03:57:38', 'My friend, the MOKOO store currently needs to be paid $2,500.\nWe will pay $2,600 this time. The remaining $100 will be used toward future orders.'),
      wa('20/08/2026, 04:27:25', 'My friend, MOKOO has 13 orders today, totaling $250.50. After deducting the existing $100.00 balance, the actual amount payable this time is $150.50.'),
      wa('21/08/2026, 04:56:18', 'my friend, we currently have25 orders from MOKOO   with a total amount of $ 300.42There is also $ 150.5pending payment, making a total amount due of  $450.92'),
    ].join('\n')
    const r = parse(text)
    expect(r.unmatched).toEqual([])
    const paid = inferPayments(r.invoices.map(i => ({ at: i.invoiceAt, totalDue: i.totalDue, newOrders: i.newOrders, previousDue: i.previousDue })), '2026-08-19T12:00:00Z')
    expect(paid.reduce((s, x) => s + x.amount, 0)).toBeCloseTo(2600, 2)
    // all of it between the first statement and the payment note
    expect(paid).toEqual([{ at: r.invoices[1].invoiceAt, from: r.invoices[0].invoiceAt, amount: 2600 }])
  })
})

describe('inferPayments: windows, credit and orders-only days', () => {
  const p = (at: string, totalDue: number, newOrders: number | null, previousDue: number | null) => ({ at, totalDue, newOrders, previousDue })

  it('each payment carries the earlier statement\'s time, even when that is before the start', () => {
    const pts = [p('2026-09-07T03:37:00Z', 1000, 200, 800), p('2026-09-08T03:37:00Z', 150, 150, 0)]
    expect(inferPayments(pts, '2026-09-07T18:00:00Z')).toEqual([{ at: '2026-09-08T03:37:00Z', from: '2026-09-07T03:37:00Z', amount: 1000 }])
  })

  it('credit stored as 0 followed by more credit is not a payment', () => {
    const pts = [p('2026-09-01T00:00:00Z', 0, null, null), p('2026-09-02T00:00:00Z', 0, 50, -50)]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('credit stored as 0 followed by a debt that used it is not a payment', () => {
    const pts = [p('2026-09-01T00:00:00Z', 0, 0, -200), p('2026-09-02T00:00:00Z', 20, 50, -30)]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('credit stored as 0 followed by new orders without a previous balance is not a payment', () => {
    const pts = [p('2026-09-01T00:00:00Z', 0, null, null), p('2026-09-02T00:00:00Z', 0, 50, null)]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([])
    const used = [p('2026-09-01T00:00:00Z', 0, null, null), p('2026-09-02T00:00:00Z', 20, 50, null)]
    expect(inferPayments(used, '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('a payment made while the store is in credit of known size is still a payment', () => {
    const more = [p('2026-09-01T00:00:00Z', 0, 0, -149.2), p('2026-09-05T00:00:00Z', 0, 300, -1149.2)]
    expect(inferPayments(more, '2026-08-01T00:00:00Z')).toEqual([{ at: '2026-09-05T00:00:00Z', from: '2026-09-01T00:00:00Z', amount: 1000 }])
    const intoDebt = [p('2026-09-01T00:00:00Z', 0, 0, -149.2), p('2026-09-05T00:00:00Z', 50.8, 300, -249.2)]
    expect(inferPayments(intoDebt, '2026-08-01T00:00:00Z')).toEqual([{ at: '2026-09-05T00:00:00Z', from: '2026-09-01T00:00:00Z', amount: 100 }])
    const spent = [p('2026-09-01T00:00:00Z', 0, 0, -149.2), p('2026-09-05T00:00:00Z', 150.8, 300, -149.2)]
    expect(inferPayments(spent, '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('two lone credit messages: the growth between them is a payment', () => {
    const r = parse([
      wa('01/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $250, which can be used for future orders.'),
      wa('05/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $750, which can be used for future orders.'),
    ].join('\n'))
    const paid = inferPayments(r.invoices.map(i => ({ at: i.invoiceAt, totalDue: i.totalDue, newOrders: i.newOrders, previousDue: i.previousDue })), '2026-08-01T00:00:00Z')
    expect(paid.map(x => x.amount)).toEqual([500])
  })

  it('a debt paid into credit still counts in full', () => {
    const pts = [p('2026-09-01T00:00:00Z', 100, 100, 0), p('2026-09-02T00:00:00Z', 0, 0, -30)]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([{ at: '2026-09-02T00:00:00Z', from: '2026-09-01T00:00:00Z', amount: 130 }])
  })

  it('credit messages read from text invent no payment', () => {
    const r = parse([
      wa('01/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $250, which can be used for future orders.'),
      wa('02/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $250. New orders today $50. Remaining credit $200 can be used for future orders.'),
      wa('03/09/2026, 03:00:00', 'My friend, the MOKOO store has a credit of $200. New orders today $230, so the total due is $30.'),
    ].join('\n'))
    expect(r.unmatched).toEqual([])
    expect(r.invoices.map(i => i.totalDue)).toEqual([0, 0, 30])
    expect(inferPayments(r.invoices.map(i => ({ at: i.invoiceAt, totalDue: i.totalDue, newOrders: i.newOrders, previousDue: i.previousDue })), '2026-08-01T00:00:00Z')).toEqual([])
  })

  it('the same orders-only amount on two days is two days of orders, both paid', () => {
    const pts = [
      p('2026-09-01T03:00:00Z', 12.5, 12.5, null),
      p('2026-09-02T03:00:00Z', 12.5, 12.5, null),
      p('2026-09-03T03:00:00Z', 20, 20, 0),
    ]
    expect(inferPayments(pts, '2026-08-01T00:00:00Z')).toEqual([
      { at: '2026-09-02T03:00:00Z', from: '2026-09-01T03:00:00Z', amount: 12.5 },
      { at: '2026-09-03T03:00:00Z', from: '2026-09-02T03:00:00Z', amount: 12.5 },
    ])
  })
})

describe('sameStatement', () => {
  const s = (at: string, raw: string, previousDue: number | null) => ({ at, totalDue: 12.5, newOrders: previousDue === null ? 12.5 : 2.4, previousDue, raw })

  it('an orders-only statement repeats only with the same text', () => {
    expect(sameStatement(s('2026-09-01T03:00:00Z', '[01/09] a $12.50 order', null), s('2026-09-02T03:00:00Z', '[02/09] a $12.50 order', null))).toBe(false)
    expect(sameStatement(s('2026-09-01T03:00:00Z', 'a $12.50 order', null), s('2026-09-02T03:00:00Z', 'a $12.50 order', null))).toBe(true)
  })

  it('a full statement repeats on its numbers alone, within two days', () => {
    expect(sameStatement(s('2026-09-01T03:00:00Z', 'x', 10), s('2026-09-02T03:00:00Z', 'y', 10))).toBe(true)
    expect(sameStatement(s('2026-09-01T03:00:00Z', 'x', 10), s('2026-09-04T03:00:00Z', 'x', 10))).toBe(false)
  })
})

describe('saveSupplierInvoices: duplicates', () => {
  const q = vi.mocked(query)
  beforeEach(() => {
    q.mockReset()
    q.mockImplementation(async (sql: string) => (/INSERT/.test(sql) ? [{ id: 1 }] : []) as never)
  })
  const nearCall = () => q.mock.calls.find(c => /SELECT id FROM finance_supplier_invoices/.test(c[0] as string))!
  const row = { label: 'MOKOO', invoiceAt: '2026-12-10T10:00:00Z', totalDue: 100, newOrders: 20, previousDue: 80, raw: 'text' }

  it('an undated row looks for the same numbers over a week; a dated one over two days', async () => {
    await saveSupplierInvoices([{ ...row, undated: true }], NOW)
    expect(nearCall()[1]).toEqual(['MOKOO', 100, 20, 80, '2026-12-10T10:00:00.000Z', 'text', '7 days'])
    q.mockClear()
    await saveSupplierInvoices([row], NOW)
    expect(nearCall()[1]?.[6]).toBe('48 hours')
  })

  it('skips an undated row when the same numbers are already saved', async () => {
    q.mockImplementation(async (sql: string) => (/SELECT id FROM finance_supplier_invoices/.test(sql) ? [{ id: 7 }] : []) as never)
    expect(await saveSupplierInvoices([{ ...row, undated: true }], NOW)).toEqual({ saved: 0, skipped: 1 })
  })

  it('orders-only rows on two days with different text are both saved', async () => {
    const day = (at: string) => ({ label: 'MOKOO', invoiceAt: at, totalDue: 12.5, newOrders: 12.5, previousDue: null, raw: `[${at}] a $12.50 order` })
    expect(await saveSupplierInvoices([day('2026-12-09T03:00:00Z'), day('2026-12-10T03:00:00Z')], NOW)).toEqual({ saved: 2, skipped: 0 })
    expect(nearCall()[0]).toMatch(/raw = \$6/)
  })
})

describe('checkInvoices', () => {
  const fail = (m: string) => new Error(m)
  const base = { label: 'MOKOO', invoiceAt: '2026-12-10T10:00:00Z', totalDue: 100 }

  it('fills the defaults and accepts credit as a negative previous balance', () => {
    const [r] = checkInvoices([{ ...base, tenantId: 'mokoo', newOrders: '50.5', previousDue: -20 }], NOW, fail)
    expect(r).toMatchObject({ label: 'MOKOO', tenantId: 'mokoo', invoiceAt: '2026-12-10T10:00:00.000Z', totalDue: 100, newOrders: 50.5, previousDue: -20, source: 'paste', raw: '', undated: false })
  })

  it('keeps the undated mark', () => {
    expect(checkInvoices([{ ...base, undated: true }], NOW, fail)[0].undated).toBe(true)
    expect(checkInvoices([{ ...base, undated: 'yes' }], NOW, fail)[0].undated).toBe(false)
  })

  it('refuses bad input', () => {
    expect(() => checkInvoices([], NOW, fail)).toThrow('nenhuma cobrança')
    expect(() => checkInvoices([{ ...base, label: ' ' }], NOW, fail)).toThrow(/loja é obrigatória/)
    expect(() => checkInvoices([{ ...base, invoiceAt: '2026-12-12T10:00:00Z' }], NOW, fail)).toThrow(/futuro/)
    expect(() => checkInvoices([{ ...base, invoiceAt: 'ontem' }], NOW, fail)).toThrow(/horário inválido/)
    expect(() => checkInvoices([{ ...base, totalDue: -1 }], NOW, fail)).toThrow(/total devido inválido/)
    expect(() => checkInvoices([{ ...base, totalDue: Infinity }], NOW, fail)).toThrow(/total devido inválido/)
    expect(() => checkInvoices([{ ...base, source: 'robot' }], NOW, fail)).toThrow(/origem inválida/)
    expect(() => checkInvoices([{ ...base, tenantId: 42 }], NOW, fail)).toThrow(/loja inválida/)
  })
})

describe('lastBillingAt', () => {
  const pt = (at: string, totalDue: number, newOrders: number | null, previousDue: number | null) => ({ at, totalDue, newOrders, previousDue })

  it('is the latest statement that billed new orders', () => {
    expect(lastBillingAt([pt('2026-12-12T03:00:00Z', 300, 100, 200), pt('2026-12-13T03:00:00Z', 420, 120, 300)])).toBe('2026-12-13T03:00:00Z')
  })

  it('a later payment note or refund does not move it', () => {
    expect(lastBillingAt([pt('2026-12-13T03:00:00Z', 900, 300, 600), pt('2026-12-13T09:00:00Z', 600, 0, 600), pt('2026-12-13T10:00:00Z', 586, -14, 600)]))
      .toBe('2026-12-13T03:00:00Z')
  })

  it('a refund note starting above the last known balance means a statement in between billed orders', () => {
    // 211.10 on day 1; three days later only the refund notes, starting from 505.80
    expect(lastBillingAt([pt('2026-12-13T03:48:00Z', 211.1, 211.1, null), pt('2026-12-16T06:33:00Z', 491.8, -14, 505.8), pt('2026-12-16T06:35:00Z', 477.8, -14, 491.8)]))
      .toBe('2026-12-16T06:33:00Z')
  })

  it('a start lower than the last balance is a payment, not billing', () => {
    expect(lastBillingAt([pt('2026-12-13T03:00:00Z', 900, 300, 600), pt('2026-12-14T09:00:00Z', 400, -10, 410)])).toBe('2026-12-13T03:00:00Z')
  })

  it('a start above a credit counts the credit as negative', () => {
    // credit of 100 left (0 due, previous + new = -100); next starts from 0: orders worth 100 were billed
    expect(lastBillingAt([pt('2026-12-11T03:00:00Z', 0, 50, -150), pt('2026-12-12T03:00:00Z', 0, -5, 5)])).toBe('2026-12-12T03:00:00Z')
  })

  it('a bare balance above the last ending also marks billing; one below does not', () => {
    expect(lastBillingAt([pt('2026-12-13T03:48:00Z', 211.1, 211.1, null), pt('2026-12-16T06:00:00Z', 505.8, null, null)])).toBe('2026-12-16T06:00:00Z')
    expect(lastBillingAt([pt('2026-12-13T03:48:00Z', 211.1, 211.1, null), pt('2026-12-16T06:00:00Z', 100, null, null)])).toBe('2026-12-13T03:48:00Z')
  })

  it('null when nothing billed orders', () => {
    expect(lastBillingAt([pt('2026-12-11T03:00:00Z', 500, null, null)])).toBeNull()
  })
})
