import { describe, expect, it } from 'vitest'
import { addDays, ageBadge, boxSeries, projectionSeries, detailSummary, fromSaoPauloInput, isTypeable, linesNeedingLook, monthName, parseAmount, seriesChange, shiftMonth, toSaoPauloInput, transitRows } from '../financeView'

describe('parseAmount', () => {
  it('reads the Brazilian and the bank way', () => {
    expect(parseAmount('12.345,67')).toBe(12345.67)
    expect(parseAmount('12,345.67')).toBe(12345.67)
    expect(parseAmount('1.234.567,8')).toBe(1234567.8)
    expect(parseAmount('12345.6')).toBe(12345.6)
    expect(parseAmount('1,5')).toBe(1.5)
    expect(parseAmount('99.90')).toBe(99.9)
    expect(parseAmount(',5')).toBe(0.5)
  })
  it('takes a lone mark with three digits after as thousands', () => {
    expect(parseAmount('1.200')).toBe(1200)
    expect(parseAmount('1,200')).toBe(1200)
    expect(parseAmount('2.500.000')).toBe(2500000)
  })
  it('accepts currency signs and minus signs', () => {
    expect(parseAmount('$ 1.200')).toBe(1200)
    expect(parseAmount('US$ 980,10')).toBe(980.1)
    expect(parseAmount('−300')).toBe(-300)
    expect(parseAmount('-$45,5')).toBe(-45.5)
  })
  it('refuses what it would have to guess', () => {
    for (const bad of ['', 'abc', '1,2,3', '12.34.5', '1234,567', '1.2,3.4', '1,234,56', '12..3', '$', '1e5']) {
      expect(parseAmount(bad), bad).toBeNull()
    }
  })
})

describe('ageBadge', () => {
  const now = new Date('2026-12-10T15:00:00Z')
  it('says never read', () => {
    expect(ageBadge({ kind: 'wise', at: null, freshness: 'missing' }, now)).toMatchObject({ label: 'sem leitura', tone: 'neg' })
  })
  it('follows the server freshness with words', () => {
    expect(ageBadge({ kind: 'wise', at: '2026-12-10T14:00:00Z', freshness: 'ok' }, now)).toMatchObject({ label: 'há 1 h', tone: 'mut' })
    expect(ageBadge({ kind: 'pushed', at: '2026-12-10T03:00:00Z', freshness: 'old' }, now)).toMatchObject({ label: 'atrasado · há 12 h', tone: 'warn' })
    expect(ageBadge({ kind: 'shopify_payments', at: '2026-12-08T15:00:00Z', freshness: 'stale' }, now)).toMatchObject({ label: 'velho · há 2 dias', tone: 'neg' })
  })
  it('gives a typed value its date, never an alarm', () => {
    const b = ageBadge({ kind: 'manual', at: '2026-11-02T15:00:00Z', freshness: 'ok' }, now)
    expect(b.tone).toBe('mut')
    expect(b.label).toMatch(/^digitado \d{2}\/11$/)
  })
})

describe('linesNeedingLook / isTypeable', () => {
  it('counts failed, missing and stale lines only', () => {
    expect(linesNeedingLook([
      { freshness: 'ok', error: null }, { freshness: 'old', error: null }, { freshness: 'stale', error: null },
      { freshness: 'missing', error: null }, { freshness: 'ok', error: 'falhou' },
    ])).toBe(3)
  })
  it('matches the kinds the server accepts typed', () => {
    expect(['manual', 'pushed', 'airwallex', 'balance_estimate'].every(k => isTypeable(k as never))).toBe(true)
    expect(['wise', 'shopify_payments', 'supplier', 'meta', 'in_transit'].some(k => isTypeable(k as never))).toBe(false)
  })
})

describe('detailSummary', () => {
  it('shopify payments: the non-zero parts', () => {
    expect(detailSummary({ kind: 'shopify_payments', detail: { balance: 1200, reserve: 300.5, scheduled: 0, inTransit: 80, payouts: [] } }))
      .toBe('saldo $1.200 · reserva $301 · a caminho $80,00')
  })
  it('balance estimate: anchor, payouts and supplier', () => {
    expect(detailSummary({ kind: 'balance_estimate', detail: {
      anchor: { amount: 5000, at: '2026-12-01T12:00:00Z' },
      added: [{ id: 'a', date: '2026-12-03', amount: 700 }, { id: 'b', date: '2026-12-05', amount: 300 }],
      paid: [{ at: '2026-12-04T00:00:00Z', amount: 400 }],
    } })).toBe('digitado $5.000 em 01/12 · +$1.000 em 2 payouts · −⁠$400 ao fornecedor')
  })
  it('balance estimate: what Meta charged the Balance card', () => {
    expect(detailSummary({ kind: 'balance_estimate', detail: {
      anchor: { amount: 1463.06, at: '2026-12-11T13:32:00Z' }, added: [], paid: [],
      charged: [{ id: 't1', at: '2026-12-12T03:00:00Z', amountUsd: 2000.5 }],
    } })).toBe('digitado $1.463 em 11/12 · −⁠$2.001 cobrado pelo Meta')
  })
  it('supplier statement', () => {
    expect(detailSummary({ kind: 'supplier', detail: { at: '2026-12-09T10:00:00Z', newOrders: 412, previousDue: 2500 } }))
      .toBe('cobrança de 09/12 · pedidos novos $412 · anterior $2.500')
  })
  it('a shape it does not know gives nothing', () => {
    expect(detailSummary({ kind: 'shopify_payments', detail: 'x' })).toBeNull()
    expect(detailSummary({ kind: 'balance_estimate', detail: { anchor: {} } })).toBeNull()
    expect(detailSummary({ kind: 'manual', detail: { note: '  conta do banco ' } })).toBe('conta do banco')
  })
  it('in transit: items newest first', () => {
    const detail = { items: [
      { amountUsd: 100, occurredAt: '2026-12-01T00:00:00Z', counterparty: 'A' },
      { amountUsd: 50, occurredAt: '2026-12-05T00:00:00Z', counterparty: '', description: 'B desc' },
      { amountUsd: 'x' },
    ] }
    expect(detailSummary({ kind: 'in_transit', detail })).toBe('2 transferências a caminho')
    expect(transitRows(detail)).toEqual([{ date: '2026-12-05', who: 'B desc', amount: 50 }, { date: '2026-12-01', who: 'A', amount: 100 }])
  })
})

describe('boxSeries', () => {
  const history = [
    { date: '2026-12-08', total: 100, operations: [{ key: 'epoch', name: 'EPOCH', share: 0.5, gross: 40, mine: 20 }] },
    { date: '2026-12-10', total: 130, operations: [{ key: 'epoch', name: 'EPOCH', share: 0.5, gross: 60, mine: 30 }] },
    { date: '2026-12-09', total: 90, operations: null }, // imported from the old app: no split
  ]
  it('one point per calendar day, gaps as null', () => {
    const s = boxSeries(history, 'epoch', '2026-12-10', 4)
    expect(s).toEqual([
      { date: '2026-12-07', value: null }, { date: '2026-12-08', value: 20 },
      { date: '2026-12-09', value: null }, { date: '2026-12-10', value: 30 },
    ])
    expect(seriesChange(s)).toMatchObject({ change: 10, from: { date: '2026-12-08' } })
  })
  it('the total uses every close, old ones too', () => {
    expect(boxSeries(history, null, '2026-12-10', 3).map(p => p.value)).toEqual([100, 90, 130])
  })
  it('the projection series reads each close\'s projection, gaps as null', () => {
    const h = [{ date: '2026-12-08', projection: 150 }, { date: '2026-12-10', projection: 170 }]
    expect(projectionSeries(h, '2026-12-10', 3).map(p => p.value)).toEqual([150, null, 170])
  })
  it('no change with fewer than two closes', () => {
    expect(seriesChange(boxSeries(history, 'relay', '2026-12-10', 3))).toBeNull()
  })
})

describe('dates and months', () => {
  it('adds days across months and years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  })
  it('shifts and names months', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
    expect(monthName('2026-12', '2026')).toBe('dezembro')
    expect(monthName('2025-12', '2026')).toBe('dezembro de 2025')
  })
})

describe('São Paulo time of an undated supplier statement', () => {
  it('shows an instant as São Paulo wall time', () => {
    expect(toSaoPauloInput('2026-12-11T00:30:00.000Z')).toBe('2026-12-10T21:30')
    expect(toSaoPauloInput('not a date')).toBe('')
  })
  it('reads the wall time back as the same instant', () => {
    expect(fromSaoPauloInput('2026-12-10T21:30')).toBe('2026-12-11T00:30:00.000Z')
    expect(fromSaoPauloInput('2026-12-10T21:30:15')).toBe('2026-12-11T00:30:00.000Z')
    const iso = '2026-07-04T15:05:00.000Z'
    expect(fromSaoPauloInput(toSaoPauloInput(iso))).toBe(iso)
  })
  it('refuses an empty or malformed value', () => {
    expect(fromSaoPauloInput('')).toBeNull()
    expect(fromSaoPauloInput('10/12/2026 21:30')).toBeNull()
  })
})
