import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountCashAccount, AccountCashView } from '@/lib/views/accountCash'

// The strip under the band and the /cobrancas list (made-up accounts, people
// and ids; vendor names are real). The view is mocked: the numbers come from
// lib/views/accountCash, tested apart.

const ctl = vi.hoisted(() => ({ view: null as AccountCashView | null, fail: false, ready: true }))
vi.mock('@/lib/views/accountCash', () => ({
  ACCOUNT_CHARGES_PARTNER_VISIBLE: false,
  loadAccountCashForPage: async () => { if (ctl.fail) throw new Error('db down'); return ctl.view },
  accountCashReady: async () => ctl.ready,
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {}, prefetch() {}, refresh() {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.spyOn(console, 'error').mockImplementation(() => {})

const { AccountCashStrip, accountCashShown, accountCashStreams } = await import('../AccountCashStrip')
const { AccountChargesList } = await import('../AccountChargesList')

const range = { from: '2026-12-01', to: '2026-12-07' }

function account(over: Partial<AccountCashAccount> = {}): AccountCashAccount {
  return {
    userId: 'user_test_a', name: 'Conta Alfa',
    stores: [{ id: 's1', name: 'Loja Um' }, { id: 's2', name: 'Loja Dois' }], excluded: [],
    operatingProfit: 1000, adjustments: 100, cashResult: 900,
    charges: 150.5, chargeCount: 2, checkCount: 0, checkTotal: 0, result: 749.5,
    coverageFrom: '2026-12-01', coverageNote: null,
    items: [
      { source: 'relay', extId: 'x1', date: '2026-12-03', counterparty: 'LINE Official Account', category: 'Software e assinaturas', accountKey: 'relay.alpha', bankLabel: 'Relay · alpha', cardLast4: '1234', amount: 100.5, by: 'regra', ruleKey: 'line-test' },
      { source: 'relay', extId: 'x2', date: '2026-12-05', counterparty: 'Higgsfield', category: 'IA', accountKey: 'relay.alpha', bankLabel: 'Relay · alpha', cardLast4: null, amount: 50, by: 'padrão', ruleKey: null },
    ],
    checks: [], out: [{ reason: 'meta', label: 'Meta (já contado no Opero)', count: 3, total: 3000 }],
    ...over,
  }
}

function view(accounts: AccountCashAccount[]): AccountCashView {
  const sum = (f: (a: AccountCashAccount) => number) => accounts.reduce((s, a) => s + f(a), 0)
  return {
    range, accounts,
    total: {
      operatingProfit: sum(a => a.operatingProfit), adjustments: sum(a => a.adjustments), cashResult: sum(a => a.cashResult),
      charges: sum(a => a.charges), chargeCount: sum(a => a.chargeCount), checkCount: sum(a => a.checkCount),
      checkTotal: sum(a => a.checkTotal), result: sum(a => a.result),
    },
  }
}

const ctx = (over: Partial<{ scope: 'store' | 'all'; split: boolean }> = {}) => {
  const split = over.split ?? false
  return {
    viewer: { kind: 'owner' as const }, selected: [], range, now: new Date('2026-12-08T12:00:00Z'),
    part: (v: number) => (split ? v / 2 : v), split, scope: over.scope ?? 'store',
    hrefWith: (p: string) => `${p}?loja=s1`, rangeLabel: '1–7 dez', today: '2026-12-08',
  }
}

const strip = async (c: ReturnType<typeof ctx>, link = true) => {
  const el = await AccountCashStrip({ ctx: c, link }) as ReactElement | null
  return el ? renderToStaticMarkup(el) : ''
}
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/\u2060/g, '').replace(/\s+/g, ' ')

beforeEach(() => { ctl.view = null; ctl.fail = false })

describe('AccountCashStrip', () => {
  it('renders nothing when the view is null (partner, no account, tables not migrated)', async () => {
    expect(await strip(ctx())).toBe('')
  })

  it('one store: the account figure, the formula, its stores and the link', async () => {
    ctl.view = view([account()])
    const t = text(await strip(ctx()))
    expect(t).toContain('Resultado da conta Conta Alfa')
    expect(t).toContain('lucro $1.000 − reembolsos e chargebacks $100 − cobranças da conta $151 (2) = $750')
    expect(t).toContain('Soma a conta inteira: Loja Um + Loja Dois')
    expect(t).toContain('ver cobranças')
    expect(await strip(ctx())).toContain('href="/cobrancas?loja=s1"')
  })

  it('Todas: "Resultado das contas", the total, and one chip per account', async () => {
    ctl.view = view([account(), account({ userId: 'user_test_b', name: 'Conta Beta', result: -200, charges: 0, chargeCount: 0, operatingProfit: -150, adjustments: 50, cashResult: -200, items: [] })])
    const t = text(await strip(ctx({ scope: 'all' })))
    expect(t).toContain('Resultado das contas')
    expect(t).toContain('= $550')
    expect(t).toContain('Conta Alfa $750')
    expect(t).toContain('Conta Beta −$200')
    expect(t).not.toContain('Soma a conta inteira')
  })

  it('checks, excluded stores and the coverage note are chips', async () => {
    ctl.view = view([account({ checkCount: 3, checkTotal: 1949.03, excluded: ['Loja Três'], coverageNote: 'banco lido desde 01/12' })])
    const t = text(await strip(ctx()))
    expect(t).toContain('3 a conferir ($1.949)')
    expect(t).toContain('Loja Três fora (sem custos)')
    expect(t).toContain('banco lido desde 01/12')
  })

  it('partner split halves every term of the formula, not the checks', async () => {
    ctl.view = view([account({ checkCount: 1, checkTotal: 80 })])
    const t = text(await strip(ctx({ split: true })))
    expect(t).toContain('(sua parte)')
    expect(t).toContain('lucro $500 − reembolsos e chargebacks $50,00 − cobranças da conta $75,25 (2) = $375')
    expect(t).toContain('1 a conferir ($80,00)')
  })

  it('"—" when nothing can be summed', async () => {
    ctl.view = view([account({ stores: [], chargeCount: 0, charges: 0, items: [], result: 0, operatingProfit: 0, adjustments: 0, cashResult: 0 })])
    const t = text(await strip(ctx()))
    expect(t).toContain('—')
    expect(t).toContain('Nenhuma loja com custos e nenhuma cobrança do banco no período')
  })

  it('a failed read is a compact error, never a thrown page', async () => {
    ctl.fail = true
    expect(text(await strip(ctx()))).toContain('O resultado da conta não carregou')
  })

  it('is shown to the owner only while partners are off', () => {
    expect(accountCashShown({ isOwner: true })).toBe(true)
    expect(accountCashShown({ isOwner: false })).toBe(false)
  })

  it('is not streamed (no skeleton) until the tables are migrated and seeded', async () => {
    ctl.ready = false
    expect(await accountCashStreams({ isOwner: true })).toBe(false)
    ctl.ready = true
    expect(await accountCashStreams({ isOwner: true })).toBe(true)
    expect(await accountCashStreams({ isOwner: false })).toBe(false)
  })
})

describe('AccountChargesList', () => {
  const render = (v: AccountCashView, c = ctx()) => renderToStaticMarkup(createElement(AccountChargesList, { ctx: c, view: v }))

  it('one block per account with its rows, card, rule tag and total', () => {
    const html = render(view([account(), account({ userId: 'user_test_b', name: 'Conta Beta', items: [], charges: 0, chargeCount: 0, out: [] })]))
    const t = text(html)
    expect(t).toContain('Cobranças da conta · Conta Alfa')
    expect(t).toContain('Cobranças da conta · Conta Beta')
    expect(t).toContain('LINE Official Account')
    expect(t).toContain('Relay · alpha · cartão 1234')
    expect(t).toContain('regra')
    expect(t).toContain('Total')
    expect(t).toContain('$150,50')
    expect(t).toContain('Nenhuma cobrança no período')
  })

  it('"A conferir" lists each row with its reason; "Fora desta lista" counts by reason', () => {
    const t = text(render(view([account({
      checkCount: 1, checkTotal: 649.6,
      checks: [{ source: 'relay', extId: 'c1', date: '2026-12-04', counterparty: 'Shopify', category: 'Shopify e apps', accountKey: 'relay.alpha', bankLabel: 'Relay · alpha', cardLast4: null, amount: 649.6, ruleKey: null, reason: 'cartão não lido do banco; uma regra de cartão pode valer' }],
    })])))
    expect(t).toContain('A conferir · 1 linha ($649,60)')
    expect(t).toContain('cartão não lido do banco')
    expect(t).toContain('Fora desta lista · 3 linhas, $3.000')
    expect(t).toContain('Meta (já contado no Opero)')
  })

  it('split: the formula is halved, the bank rows stay whole', () => {
    const t = text(render(view([account()]), ctx({ split: true })))
    expect(t).toContain('= $375')
    expect(t).toContain('$100,50')
    expect(t).toContain('as cobranças abaixo estão inteiras')
  })
})
