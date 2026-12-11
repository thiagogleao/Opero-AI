import { describe, expect, it, vi } from 'vitest'

// The bridge's arithmetic is pure; nothing here touches the database.
vi.mock('../db', () => ({ query: vi.fn(), pool: {} }))
vi.mock('../finance/meta', () => ({ metaOwed: vi.fn() }))
vi.mock('../finance/supplier', () => ({ latestDueByTenant: vi.fn(), supplierPaymentsSince: vi.fn(), supplierBilled: vi.fn() }))
vi.mock('../finance/transactions', () => ({ inTransit: vi.fn() }))

import {
  assembleBridge, assembleOperation, dayStartIso, mineAt, operoSupplierCost, pickSnapshots, sumOperations,
  INTERNAL_LABEL, REFUNDS_LABEL, SUPPLIER_LABEL, THIRD_PARTY_LABEL, UNCLASSIFIED_LABEL, WITHDRAWALS_LABEL,
  type BridgeOperationInput, type BridgeTenantInput,
} from '../finance/bridge'

const tenant = (over: Omit<Partial<BridgeTenantInput>, 'summary'> & { summary?: Partial<BridgeTenantInput['summary']> }): BridgeTenantInput => ({
  tenantId: 't', name: 'Loja', adjustments: 0, supplier: null, ...over,
  summary: { configured: true, netProfit: 0, totalCogs: 0, totalShipping: 0, totalAdditionalUnitSavings: 0, ...over.summary },
})
const op = (over: Partial<BridgeOperationInput>): BridgeOperationInput => ({
  key: 'op', name: 'Op', share: 1, tenants: [], startMine: null, endMine: null, transactions: [], ...over,
})
const tx = (kind: string | null, category: string | null, inflow: number, outflow: number, count = 1, missingUsd = 0) =>
  ({ kind, category, inflow, outflow, count, missingUsd })

const relay = op({
  key: 'relay', name: 'Relay', share: 0.5,
  tenants: [
    tenant({
      tenantId: 'a', name: 'Loja A', adjustments: 40,
      summary: { netProfit: 1000, totalCogs: 600, totalAdditionalUnitSavings: 100 },
      supplier: { newOrders: 700, invoices: 3, missingNewOrders: 0 },
    }),
    tenant({ tenantId: 'b', name: 'Loja B', summary: { netProfit: 200, totalCogs: 100, totalShipping: 50 } }),
  ],
  startMine: 10000, endMine: 10100,
  transactions: [
    tx('expense', 'IA', 0, -300, 2),
    tx('expense', 'IA', 20, 0),           // a refunded charge nets against its category
    tx('fx', null, 0, -10),
    tx('third_party_ads', null, 500, -800, 3),
    tx('withdrawal', null, 0, -30000, 2),
    tx('ads', 'Facebook', 0, -999),       // Opero already counts Meta
    tx('supplier', null, 0, -5000),       // and product cost
  ],
})

describe('assembleOperation', () => {
  const r = assembleOperation(relay)

  it('takes the owner share of Opero profit and of the real change', () => {
    expect(r.operoProfit).toBe(600)
    expect(r.realChange).toBe(100)
  })

  it('compares the supplier bill with product + packaging + fees − discount + shipping', () => {
    expect(operoSupplierCost({ configured: true, netProfit: 0, totalCogs: 600, totalShipping: 25, totalAdditionalUnitSavings: 100 })).toBe(525)
    const s = r.steps.find(x => x.label === SUPPLIER_LABEL)!
    // (700 billed − 500 Opero) × 0.5, only for the store with a supplier line
    expect(s.amount).toBe(-100)
    expect(s.detail).toContain('Loja A')
    expect(s.detail).not.toContain('Loja B')
  })

  it('subtracts refunds and chargebacks the headline leaves out', () => {
    expect(r.steps.find(x => x.label === REFUNDS_LABEL)!.amount).toBe(-20)
  })

  it('groups outside spending by category, nets third-party ads, and ignores ads/supplier movements', () => {
    expect(r.steps.map(s => s.label)).toEqual([SUPPLIER_LABEL, REFUNDS_LABEL, 'IA', 'Câmbio e taxas', THIRD_PARTY_LABEL, WITHDRAWALS_LABEL])
    expect(r.steps.find(x => x.label === 'IA')!.amount).toBe(-140)
    expect(r.steps.find(x => x.label === 'Câmbio e taxas')!.amount).toBe(-5)
    expect(r.steps.find(x => x.label === THIRD_PARTY_LABEL)!.amount).toBe(-150)
  })

  it('lists withdrawals at zero: the money changed pocket', () => {
    const w = r.steps.find(x => x.label === WITHDRAWALS_LABEL)!
    expect(w.amount).toBe(0)
    expect(w.detail).toContain('15.000,00')
  })

  it('leaves the rest unexplained', () => {
    // 100 − (600 − 100 − 20 − 140 − 5 − 150)
    expect(r.unexplained).toBe(-85)
  })

  it('has no Opero profit (and no unexplained) for an operation without stores', () => {
    const a = assembleOperation(op({ key: 'airwallex', name: 'Airwallex', startMine: 500, endMine: 300, transactions: [tx('expense', 'Restaurante', 0, -120, 4)] }))
    expect(a.operoProfit).toBeNull()
    expect(a.realChange).toBe(-200)
    expect(a.steps).toEqual([{ label: 'Restaurante', amount: -120, detail: '4 movimentos' }])
    expect(a.unexplained).toBeNull()
  })

  it('has no real change without a starting close', () => {
    const a = assembleOperation(op({ tenants: [tenant({ summary: { netProfit: 10 } })], startMine: null, endMine: 50 }))
    expect(a.realChange).toBeNull()
    expect(a.unexplained).toBeNull()
  })

  it('skips stores without bills or with bills missing new orders', () => {
    const a = assembleOperation(op({
      tenants: [
        tenant({ tenantId: 'x', name: 'Sem Cobrança', supplier: { newOrders: 0, invoices: 0, missingNewOrders: 0 }, summary: { totalCogs: 300 } }),
        tenant({ tenantId: 'y', name: 'Falhou', supplier: 'error', summary: { totalCogs: 300 } }),
        tenant({ tenantId: 'z', name: 'Parcial', supplier: { newOrders: 90, invoices: 2, missingNewOrders: 1 }, summary: { totalCogs: 100 } }),
      ],
    }))
    expect(a.steps.find(x => x.label === SUPPLIER_LABEL)).toBeUndefined()
    expect(a.notes).toEqual(expect.arrayContaining([
      'Sem Cobrança: nenhuma cobrança do fornecedor no período',
      'Falhou: cobranças do fornecedor não lidas agora',
      'Parcial: 1 cobrança do fornecedor sem "pedidos novos" no período; fica fora da ponte',
    ]))
  })

  it('names stores whose costs are not configured', () => {
    const a = assembleOperation(op({ tenants: [tenant({ name: 'Nova', summary: { configured: false } })] }))
    expect(a.notes).toEqual(['Nova: custos não configurados no Opero, o lucro dela não desconta produto'])
  })

  it('shows internal transfers and unclassified movements without counting them', () => {
    const a = assembleOperation(op({ transactions: [tx('internal', null, 0, -9000), tx(null, null, 0, -42, 2), tx('expense', 'Zero', 10, -10)] }))
    expect(a.steps.map(s => [s.label, s.amount])).toEqual([[INTERNAL_LABEL, 0], [UNCLASSIFIED_LABEL, 0]])
  })

  it('still shows a kind typed by hand that the bridge does not know', () => {
    const a = assembleOperation(op({ transactions: [tx('loan', null, 0, -75), tx('payout', null, 900, 0)] }))
    expect(a.steps).toEqual([{ label: 'loan', amount: -75, detail: '1 movimento' }])
  })

  it('keeps a group whose dollar value is partly missing', () => {
    const a = assembleOperation(op({ transactions: [tx('expense', 'Viagem', 0, 0, 1, 1)] }))
    expect(a.steps[0]).toEqual({ label: 'Viagem', amount: 0, detail: '1 movimento · 1 sem valor em dólar ficaram fora' })
  })
})

describe('sumOperations', () => {
  const r = assembleOperation(relay)
  const air = assembleOperation(op({ key: 'airwallex', name: 'Airwallex', startMine: 500, endMine: 300, transactions: [tx('expense', 'IA', 0, -60), tx('fx', null, 0, -4)] }))

  it('adds profit where there is any, real change of every operation, and merges steps', () => {
    const t = sumOperations([r, air])
    expect(t.operoProfit).toBe(600)
    expect(t.realChange).toBe(-100)
    expect(t.steps.find(s => s.label === 'IA')!.amount).toBe(-200)
    expect(t.steps.find(s => s.label === 'Câmbio e taxas')!.amount).toBe(-9)
    // operations without stores still move the total: −100 − (600 − 415 − 64)
    expect(t.unexplained).toBe(-221)
    expect(t.steps.find(s => s.label === 'IA')!.detail).toBe('Relay −⁠$140,00 · Airwallex −⁠$60,00')
  })

  it('has no total real change when an operation is missing from a close', () => {
    const t = sumOperations([r, { ...air, realChange: null, unexplained: null }])
    expect(t.realChange).toBeNull()
    expect(t.unexplained).toBeNull()
    expect(t.notes).toContain('sem valor no fechamento: Airwallex')
  })

  it('has no Opero profit when no operation has a store', () => {
    expect(sumOperations([air]).operoProfit).toBeNull()
  })
})

describe('pickSnapshots', () => {
  const ops = (mine: number) => [{ key: 'relay', name: 'Relay', share: 0.5, gross: mine * 2, mine }]
  const history = [
    { date: '2026-11-20', operations: null },
    { date: '2026-11-28', operations: ops(100) },
    { date: '2026-12-03', operations: ops(250) },
    { date: '2026-12-05', operations: ops(400) },
  ]

  it('starts at the last close before the period and aligns the window to the closes', () => {
    const s = pickSnapshots(history, '2026-12-01', '2026-12-04')
    expect(s.start?.date).toBe('2026-11-28')
    expect(s.end?.date).toBe('2026-12-03')
    expect(s.window).toEqual({ from: '2026-11-29', to: '2026-12-03' })
    expect(s.comparable).toBe(true)
    expect(s.firstSnapshot).toBe('2026-11-28')
    expect(mineAt(s.end, 'relay')! - mineAt(s.start, 'relay')!).toBe(150)
    expect(mineAt(s.end, 'wise')).toBeNull()
  })

  it('cannot start from a point imported without operations', () => {
    const s = pickSnapshots(history, '2026-11-21', '2026-12-05')
    expect(s.start?.date).toBe('2026-11-20')
    expect(s.comparable).toBe(false)
    expect(s.window).toEqual({ from: '2026-11-21', to: '2026-12-05' })
  })

  it('is not comparable when no close falls inside the period', () => {
    const s = pickSnapshots(history, '2026-11-29', '2026-12-02')
    expect(s.comparable).toBe(false)
  })
})

describe('assembleBridge', () => {
  it('returns the window, the closes and the total', () => {
    const b = assembleBridge({
      from: '2026-11-29', to: '2026-12-03', requested: { from: '2026-12-01', to: '2026-12-04' },
      firstSnapshot: '2026-11-28', startSnapshot: '2026-11-28', endSnapshot: '2026-12-03',
      operations: [relay], notes: ['nota geral'],
    })
    expect(b.from).toBe('2026-11-29')
    expect(b.requested).toEqual({ from: '2026-12-01', to: '2026-12-04' })
    expect(b.operations[0].unexplained).toBe(-85)
    expect(b.total.unexplained).toBe(-85)
    expect(b.total.notes).toEqual(['nota geral'])
  })
})

describe('dayStartIso', () => {
  it('finds midnight in the zone without a fixed offset', () => {
    expect(dayStartIso('2026-12-01')).toBe('2026-12-01T03:00:00.000Z')
    expect(dayStartIso('2026-12-01', 'Asia/Tokyo')).toBe('2026-11-30T15:00:00.000Z')
    expect(dayStartIso('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z')
    expect(dayStartIso('2026-03-09', 'America/New_York')).toBe('2026-03-09T04:00:00.000Z')
  })
})

// The account result (lib/views/accountCash.ts) subtracts bank charges from
// the engine's cashResult. The bridge subtracts bank expenses itself, so it
// must keep starting from netProfit: starting from cashResult or from the
// account result would take the same charges off twice.
describe('the bridge starts from netProfit, never from a cash result', () => {
  it('operoProfit = Σ netProfit × share, whatever cashResult or account result ride along', () => {
    const withCash = (t: BridgeTenantInput, extra: Record<string, number>) => ({ ...t, ...extra }) as BridgeTenantInput
    const o = assembleOperation(op({
      share: 0.5,
      tenants: [
        withCash(tenant({ tenantId: 'a', adjustments: 100, summary: { netProfit: 1000 } }), { cashResult: 900, accountResult: -5000 }),
        withCash(tenant({ tenantId: 'b', adjustments: 0, summary: { netProfit: 300 } }), { cashResult: 300, accountResult: 42 }),
      ],
    }))
    expect(o.operoProfit).toBe((1000 + 300) * 0.5)
    // refunds and chargebacks are a separate step, not folded into the start
    expect(o.steps.find(s => s.label === REFUNDS_LABEL)!.amount).toBe(-50)
  })
})
