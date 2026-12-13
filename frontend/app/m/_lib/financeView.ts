/**
 * Pure helpers of the phone's Finanças (no React, no fetch): the age badge of
 * a line, the one-line summary of its detail, the 30-day series of a box from
 * the daily history, and the amount the owner types. Kept apart so they are
 * tested without a browser (__tests__/financeView.test.ts).
 */

import type { FinanceLine, FinanceSnapshot, Freshness, LineKind } from '@/lib/finance/core'
import { formatDdMm, formatMoney, formatRelativeTime, plural } from '@/lib/format'

/** The kinds the server lets the owner type (core.ts TYPEABLE): pushed and
 *  Airwallex as a fallback when their reader is down, the Balance as the
 *  estimate's new anchor. */
export const TYPEABLE_KINDS: LineKind[] = ['manual', 'pushed', 'airwallex', 'balance_estimate']
export const isTypeable = (kind: LineKind) => TYPEABLE_KINDS.includes(kind)

export const KIND_LABEL: Record<LineKind, string> = {
  manual: 'digitado',
  pushed: 'enviado pelo PC',
  airwallex: 'Airwallex',
  wise: 'Wise',
  shopify_payments: 'Shopify Payments',
  balance_estimate: 'Balance estimado',
  supplier: 'fornecedor',
  meta: 'Meta a cobrar',
  in_transit: 'em trânsito',
}

export type BadgeTone = 'mut' | 'warn' | 'neg'
export interface AgeBadge { label: string; tone: BadgeTone; title: string }

/** Kinds whose value never ages (core.ts AGE_LIMITS null): the date says enough. */
const FIXED: LineKind[] = ['manual', 'in_transit']

/**
 * The badge beside a line: how old its value is, in words, with the server's
 * freshness as the tone (never colour alone: the words carry it). A failed
 * read keeps its last good value, so the badge still shows that value's age.
 */
export function ageBadge(line: Pick<FinanceLine, 'kind' | 'at' | 'freshness'>, now: Date): AgeBadge {
  if (line.freshness === 'missing' || !line.at) return { label: 'sem leitura', tone: 'neg', title: 'Nunca foi lido nem digitado' }
  const when = new Date(line.at)
  const exact = `${formatDdMm(isoDay(when))} ${String(when.getHours()).padStart(2, '0')}h${String(when.getMinutes()).padStart(2, '0')}`
  if (FIXED.includes(line.kind)) {
    return { label: line.kind === 'manual' ? `digitado ${formatDdMm(isoDay(when))}` : formatRelativeTime(when, now), tone: 'mut', title: `Valor de ${exact}` }
  }
  const tone: Record<Freshness, BadgeTone> = { ok: 'mut', old: 'warn', stale: 'neg', missing: 'neg' }
  const word = line.freshness === 'stale' ? 'velho · ' : line.freshness === 'old' ? 'atrasado · ' : ''
  return { label: `${word}${formatRelativeTime(when, now)}`, tone: tone[line.freshness], title: `Lido em ${exact}` }
}

/** The device's calendar day of an instant (the badge is read on this phone). */
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** How many lines of a box need a look: failed, never read, or stale. */
export function linesNeedingLook(lines: Pick<FinanceLine, 'freshness' | 'error'>[]): number {
  return lines.filter(l => l.error || l.freshness === 'stale' || l.freshness === 'missing').length
}

// ─── Detail, one line ─────────────────────────────────────────────────────────

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const sumOf = (list: unknown[], field: string) => list.reduce<number>((s, x) => s + (num(obj(x)?.[field]) ?? 0), 0)

/**
 * What stands behind a line's number, in one short line for the phone. The
 * detail is whatever the reader stored (`unknown`): every field is checked,
 * and a shape it does not know gives no line rather than a wrong one.
 */
export function detailSummary(line: Pick<FinanceLine, 'kind' | 'detail'>): string | null {
  const d = obj(line.detail)
  if (!d) return null
  switch (line.kind) {
    case 'shopify_payments': {
      const parts: [string, number | null][] = [['saldo', num(d.balance)], ['reserva', num(d.reserve)], ['agendado', num(d.scheduled)], ['a caminho', num(d.inTransit)],
        // PAID by Shopify, deposit not yet in the bank's movements
        ['pago, ainda não caiu no banco', num(d.paidNotLandedSum)]]
      const shown = parts.filter(([, v]) => v !== null && Math.abs(v) >= 0.005).map(([k, v]) => `${k} ${formatMoney(v)}`)
      if (typeof d.landingNote === 'string' && d.landingNote.trim()) shown.push(d.landingNote.trim())
      return shown.length ? shown.join(' · ') : null
    }
    case 'balance_estimate': {
      const anchor = obj(d.anchor)
      const amount = num(anchor?.amount)
      const at = typeof anchor?.at === 'string' ? anchor.at : null
      if (amount === null || !at) return null
      const added = arr(d.added), paid = arr(d.paid), charged = arr(d.charged)
      const bits = [`digitado ${formatMoney(amount)} em ${formatDdMm(at.slice(0, 10))}`]
      if (added.length) bits.push(`+${formatMoney(sumOf(added, 'amount'))} em ${plural(added.length, 'payout', 'payouts')}`)
      if (paid.length) bits.push(`${formatMoney(-sumOf(paid, 'amount'))} ao fornecedor`)
      // Meta charges the Balance card; the meta line dropped by the same amount
      if (charged.length) bits.push(`${formatMoney(-sumOf(charged, 'amountUsd'))} cobrado pelo Meta`)
      // server warnings: stale payouts reading, supplier payment straddling the typed balance
      const note = typeof d.note === 'string' ? d.note.trim() : ''
      if (note) bits.push(note)
      return bits.join(' · ')
    }
    case 'supplier': {
      const at = typeof d.at === 'string' ? d.at : null
      const bits: string[] = []
      if (at) bits.push(`cobrança de ${formatDdMm(at.slice(0, 10))}`)
      const orders = num(d.newOrders)
      // newOrders is the dollar amount the supplier added, not a count of orders
      if (orders !== null) bits.push(`pedidos novos ${formatMoney(orders)}`)
      const prev = num(d.previousDue)
      if (prev !== null) bits.push(`anterior ${formatMoney(prev)}`)
      const credit = num(d.credit)
      if (credit !== null && credit > 0) bits.push(`crédito com o fornecedor ${formatMoney(credit)} (conta como dinheiro)`)
      const paid = num(d.paidPendingSum)
      if (paid !== null && paid > 0) bits.push(`menos ${formatMoney(paid)} já pagos pelo banco, que a cobrança ainda não mostra`)
      // the cost of the orders placed after the statement, until the next one bills them
      const accrued = num(d.accruedSum)
      if (accrued !== null && accrued > 0) {
        const n = num(d.accruedOrders) ?? 0
        bits.push(`mais ${formatMoney(accrued)} de ${plural(n, 'pedido', 'pedidos')} depois da cobrança (custo calculado)`)
      }
      return bits.length ? bits.join(' · ') : null
    }
    case 'meta': {
      const accounts = arr(d.accounts)
      const unread = arr(d.unread)
      if (!accounts.length && !unread.length) return null
      const bits = [`${plural(accounts.length, 'conta', 'contas')} lida${accounts.length === 1 ? '' : 's'}`]
      if (unread.length) bits.push(`${unread.length} sem leitura`)
      // charged to the card already, not yet out of the bank balance
      const unlanded = num(d.unlandedSum)
      if (unlanded !== null && unlanded > 0) bits.push(`mais ${formatMoney(unlanded)} já cobrados que o banco ainda não mostra`)
      return bits.join(' · ')
    }
    case 'in_transit': {
      const items = transitRows(d)
      return items.length ? `${plural(items.length, 'transferência', 'transferências')} a caminho` : 'nada a caminho'
    }
    default: {
      const note = typeof d.note === 'string' ? d.note.trim() : ''
      return note || null
    }
  }
}

// ─── Supplier statement time (undated pastes) ─────────────────────────────────

const SP_TZ = 'America/Sao_Paulo'
const spFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: SP_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** An instant as São Paulo wall time, "YYYY-MM-DDTHH:MM" (a datetime-local value). */
function spWall(ms: number): string {
  const parts = spFormat.formatToParts(new Date(ms))
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

/** An ISO instant as the value of a datetime-local input, in São Paulo time ('' when unreadable). */
export function toSaoPauloInput(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? spWall(ms) : ''
}

/**
 * A datetime-local value read as São Paulo wall time, back to an ISO instant;
 * null when it is empty or malformed. The offset is taken from the zone at
 * that instant, not assumed, so a future DST rule would still come out right.
 */
export function fromSaoPauloInput(local: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(local.trim())
  if (!m) return null
  const asUtc = Date.parse(`${m[1]}:00Z`)
  if (!Number.isFinite(asUtc)) return null
  let ms = asUtc
  for (let i = 0; i < 2; i++) ms = asUtc - (Date.parse(`${spWall(ms)}:00Z`) - ms)
  return new Date(ms).toISOString()
}

export interface TransitRow { date: string; who: string; amount: number }

/** The in-transit transfers of a line, newest first, for the expanded box. */
export function transitRows(detail: unknown): TransitRow[] {
  return arr(obj(detail)?.items)
    .map(x => obj(x))
    .filter((x): x is Record<string, unknown> => !!x && num(x.amountUsd) !== null)
    .map(x => ({
      date: typeof x.occurredAt === 'string' ? x.occurredAt.slice(0, 10) : '',
      who: typeof x.counterparty === 'string' && x.counterparty ? x.counterparty : typeof x.description === 'string' ? x.description : '',
      amount: num(x.amountUsd)!,
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
}

// ─── History ──────────────────────────────────────────────────────────────────

/** "2026-12-10" + n days, on the calendar (UTC arithmetic, no clock). */
export function addDays(iso: string, n: number): string {
  const t = Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000
  return new Date(t).toISOString().slice(0, 10)
}

export interface SeriesPoint { date: string; value: number | null }

/**
 * The last `days` calendar days ending on `today`, one point a day: the box's
 * part (`opKey`) or the total (`opKey` null) of that day's close. A day with
 * no close, or a close from the old Opero Finance (no per-box split), is null,
 * so the sparkline shows the gap instead of inventing a value.
 */
export function boxSeries(history: Pick<FinanceSnapshot, 'date' | 'total' | 'operations'>[], opKey: string | null, today: string, days = 30): SeriesPoint[] {
  const byDay = new Map(history.map(h => [h.date, h]))
  const out: SeriesPoint[] = []
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i)
    const snap = byDay.get(date)
    let value: number | null = null
    if (snap) {
      if (opKey === null) value = snap.total
      else value = snap.operations?.find(o => o.key === opKey)?.mine ?? null
    }
    out.push({ date, value })
  }
  return out
}

/** The projection (total + every entry) of each day's close, same calendar as boxSeries. */
export function projectionSeries(history: Pick<FinanceSnapshot, 'date' | 'projection'>[], today: string, days = 30): SeriesPoint[] {
  const byDay = new Map(history.map(h => [h.date, h]))
  const out: SeriesPoint[] = []
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i)
    const v = byDay.get(date)?.projection
    out.push({ date, value: typeof v === 'number' && Number.isFinite(v) ? v : null })
  }
  return out
}

/** First and last known values of a series, for "desde dd/mm: +$X". */
export function seriesChange(points: SeriesPoint[]): { from: SeriesPoint; to: SeriesPoint; change: number } | null {
  const known = points.filter(p => p.value !== null)
  if (known.length < 2) return null
  const from = known[0], to = known[known.length - 1]
  return { from, to, change: Math.round((to.value! - from.value!) * 100) / 100 }
}

// ─── Typing an amount ─────────────────────────────────────────────────────────

/**
 * The amount the owner types, either way he writes it: "12.345,67" (Brazil),
 * "12,345.67" (the bank's screen), "12345.6", "$ 1.200", "−300". The last of
 * "." and "," is the decimal mark when both appear; alone, it is decimal only
 * with one or two digits after it ("1,5", "99.90"), since three digits after a
 * lone mark is a thousands group ("1.200" is twelve hundred, never 1.2).
 * Anything else is null: the screen asks again rather than save a guess.
 */
export function parseAmount(input: string): number | null {
  let t = input.trim().replace(/^(US\$|R\$|\$|USD)\s*/i, '').replace(/\s+/g, '').replace(/[−–]/g, '-')
  let neg = false
  if (t.startsWith('-')) { neg = true; t = t.slice(1) }
  t = t.replace(/^(US\$|\$)/i, '')
  if (!t || !/^[\d.,]+$/.test(t) || !/\d/.test(t)) return null
  const lastDot = t.lastIndexOf('.'), lastComma = t.lastIndexOf(',')
  let intPart = t, frac = ''
  if (lastDot >= 0 && lastComma >= 0) {
    const at = Math.max(lastDot, lastComma)
    intPart = t.slice(0, at); frac = t.slice(at + 1)
    const group = at === lastDot ? ',' : '.'
    if (intPart.includes(at === lastDot ? '.' : ',')) return null // the decimal mark twice
    if (!groupsOk(intPart, group)) return null
    intPart = intPart.split(group).join('')
  } else if (lastDot >= 0 || lastComma >= 0) {
    const mark = lastDot >= 0 ? '.' : ','
    const pieces = t.split(mark)
    const tail = pieces[pieces.length - 1]
    if (pieces.length === 2 && tail.length >= 1 && tail.length <= 2) { intPart = pieces[0]; frac = tail }
    else {
      if (!groupsOk(t, mark)) return null
      intPart = pieces.join('')
    }
  }
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(frac) || frac.length > 2 || (!intPart && !frac)) return null
  const n = Number(`${intPart || '0'}.${frac || '0'}`)
  if (!Number.isFinite(n) || n >= 1e11) return null
  return Math.round((neg ? -n : n) * 100) / 100
}

/** "1.234.567" with "." as the group mark: groups of three after the first. */
function groupsOk(s: string, group: string): boolean {
  const g = s.split(group)
  return g[0].length >= 1 && g[0].length <= 3 && g.slice(1).every(x => x.length === 3)
}

// ─── Months ───────────────────────────────────────────────────────────────────

export const monthOf = (today: string) => today.slice(0, 7)

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number)
  const i = y * 12 + (m - 1) + delta
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
export function monthName(month: string, thisYear?: string): string {
  const [y, m] = month.split('-')
  const name = MONTHS[Number(m) - 1] ?? month
  return thisYear && y === thisYear ? name : `${name} de ${y}`
}
