import type { FinanceLine, FinanceLineKind, Freshness } from '../../../../preload'
import { usd } from '../../lib/portfolio'

/**
 * Formatting and small rules shared by the Finanças screens. Amounts are USD
 * with cents everywhere, like the old screen: this is money in the bank, and
 * a rounded dollar hides the difference between two readings.
 */

export const money = (v: number) => usd(v, 2)

/** "+$12.30", "-$4.00", "$0.00". */
export const signedMoney = (v: number) => (Math.abs(v) < 0.005 ? usd(0, 2) : `${v > 0 ? '+' : ''}${usd(v, 2)}`)

/** Axis ticks: "$12k", "-$3k", "$800". */
export const moneyTick = (v: number) =>
  Math.abs(v) >= 1000 ? `${v < 0 ? '-' : ''}$${(Math.abs(v) / 1000).toFixed(Math.abs(v) >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k` : usd(v)

export const upDownColor = (v: number) => (v > 0.005 ? '#22c55e' : v < -0.005 ? '#ef4444' : '#888')

/** "agora", "há 12 min", "há 5 h", "há 3 dias" from an ISO instant. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return 'nunca'
  const min = (now - Date.parse(iso)) / 60000
  if (!Number.isFinite(min)) return '—'
  if (min < 1) return 'agora'
  if (min < 60) return `há ${Math.round(min)} min`
  if (min < 48 * 60) return `há ${Math.round(min / 60)} h`
  return `há ${Math.round(min / 1440)} dias`
}

/** "11/12 14:05" on this machine's clock. */
export const dayTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'

/** "2026-12-11" → "11/12". */
export const dayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
/** "2026-12" → "dezembro de 2026". */
export const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1] ?? ym} de ${ym.slice(0, 4)}`

export function shiftMonth(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(y, m - 1 + n, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export const FRESH_COLOR: Record<Freshness, string> = { ok: '#22c55e', old: '#eab308', stale: '#ef4444', missing: '#555' }
export const FRESH_LABEL: Record<Freshness, string> = { ok: 'em dia', old: 'antigo', stale: 'velho demais', missing: 'sem leitura' }
const FRESH_RANK: Record<Freshness, number> = { ok: 0, old: 1, stale: 2, missing: 3 }
export const worstFreshness = (list: Freshness[]): Freshness =>
  list.reduce<Freshness>((w, f) => (FRESH_RANK[f] > FRESH_RANK[w] ? f : w), 'ok')

/** Where a value came from, in the owner's words. */
export type SourceBadge = 'auto' | 'PC' | 'digitado' | 'estimado'
export function sourceBadge(line: Pick<FinanceLine, 'source' | 'kind'>): SourceBadge | null {
  if (line.kind === 'balance_estimate') return line.source ? 'estimado' : null
  if (!line.source) return null
  if (line.source === 'pc') return 'PC'
  if (line.source === 'estimate') return 'estimado'
  // a supplier statement is pasted by the owner: typed, even if parsed
  if (line.source === 'manual' || line.kind === 'supplier' || line.kind === 'manual') return 'digitado'
  return 'auto'
}
export const BADGE_COLOR: Record<SourceBadge, string> = { auto: '#3b82f6', PC: '#06b6d4', digitado: '#a78bfa', estimado: '#f59e0b' }

/**
 * Kinds the owner may type (core.ts TYPEABLE): his own values, and the
 * automatic ones as a fallback when the reader or the PC task is down.
 */
export const TYPEABLE: FinanceLineKind[] = ['manual', 'pushed', 'airwallex', 'balance_estimate']

/** 0.5 → "÷2", 1/3 → "÷3", 0.25 → "25%". */
export const shareLabel = (share: number) =>
  Math.abs(share - 0.5) < 1e-9 ? '÷2' : Math.abs(share - 1 / 3) < 1e-6 ? '÷3' : `${Math.round(share * 100)}%`

/** Electron prefixes errors from the main process; keep the message. */
export const errText = (err: unknown) =>
  String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/**
 * A typed amount, in either writing: "1.234,56" and "1,234.56" are both
 * 1234.56, "1.234" and "1,234" are 1234, "12,5" is 12.5. Null when it is not
 * a number.
 */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/[\s$R]/g, '')
  const neg = /^-|^\(.*\)$/.test(s)
  s = s.replace(/[-()]/g, '')
  if (!s) return null
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',')
  if (lastDot >= 0 && lastComma >= 0) {
    // Both: whichever comes last is the decimal point.
    const dec = lastDot > lastComma ? '.' : ','
    s = s.split(dec === '.' ? ',' : '.').join('').replace(dec, '.')
  } else {
    const sep = lastComma >= 0 ? ',' : lastDot >= 0 ? '.' : null
    if (sep) {
      const parts = s.split(sep)
      // One separator followed by exactly three digits reads as thousands
      // ("1,234"); several are always thousands; otherwise it is the decimal.
      const thousands = parts.length > 2 || (parts.length === 2 && parts[1].length === 3 && parts[0].length > 0 && parts[0] !== '0')
      s = thousands ? parts.join('') : parts.join('.')
    }
  }
  if (!/^\d*\.?\d*$/.test(s) || s === '.') return null
  const n = Number(s)
  return Number.isFinite(n) ? (neg ? -n : n) : null
}

/** One stable colour per operation, in the order the server lists them. */
export const OP_COLORS = ['#22c55e', '#3b82f6', '#f59e0b', '#a855f7', '#06b6d4', '#ec4899', '#84cc16', '#ef4444', '#eab308', '#14b8a6']

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export const str = (v: unknown): string => (typeof v === 'string' ? v : '')
