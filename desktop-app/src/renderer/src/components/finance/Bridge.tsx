import { useCallback, useEffect, useRef, useState } from 'react'
import type { BridgeOperation, ProfitBridge } from '../../../../preload'
import { addDays } from '../../lib/portfolio'
import { money, signedMoney, dayMonth, errText, shareLabel, upDownColor } from './format'
import { card, input, SectionTitle, Banner, Button, Segmented, Tag, Loading } from './ui'

/**
 * Lucro: why Opero's profit is higher than the real one. Per box, the bridge
 * from the profit Opero shows to how much the money actually grew, step by
 * step (what Opero does not see), with what is left unexplained called out
 * when it is large.
 */

type Period = '7d' | '30d' | 'mtd' | 'lastmonth' | 'custom'
const PERIOD_LABEL: Record<Period, string> = { '7d': '7 dias', '30d': '30 dias', mtd: 'Este mês', lastmonth: 'Mês passado', custom: 'Escolher' }

/** Closed days only, except "este mês", which runs to today like the rest of the app. */
function rangeOf(p: Period, today: string, custom: { from: string; to: string }): { from: string; to: string } {
  if (p === '7d') return { from: addDays(today, -7), to: addDays(today, -1) }
  if (p === '30d') return { from: addDays(today, -30), to: addDays(today, -1) }
  if (p === 'mtd') return { from: `${today.slice(0, 7)}-01`, to: today }
  if (p === 'lastmonth') {
    const end = addDays(`${today.slice(0, 7)}-01`, -1)
    return { from: `${end.slice(0, 7)}-01`, to: end }
  }
  return custom
}

const cache = new Map<string, ProfitBridge>()

/**
 * The dates actually compared once the server answered: it moves the window
 * to the daily closes it has, so the asked period is shown only as "pedido"
 * when it differs. Before the answer, the asked dates are a placeholder.
 */
function periodText(data: ProfitBridge | null, from: string, to: string): string {
  if (data) {
    const asked = data.requested ? ` (pedido ${dayMonth(data.requested.from)} → ${dayMonth(data.requested.to)})` : ''
    return `${dayMonth(data.from)} → ${dayMonth(data.to)}${asked}`
  }
  return from && to ? `${dayMonth(from)} → ${dayMonth(to)}` : ''
}

function closesTitle(data: ProfitBridge): string | undefined {
  if (data.startSnapshot === undefined && data.endSnapshot === undefined) return undefined
  const day = (d: string | null | undefined) => (d ? dayMonth(d) : 'nenhum')
  return `Fechamentos comparados: ${day(data.startSnapshot)} e ${day(data.endSnapshot)}`
}

export default function Bridge({ today }: { today: string }) {
  const [period, setPeriod] = useState<Period>('30d')
  const [custom, setCustom] = useState({ from: addDays(today, -14), to: addDays(today, -1) })
  const { from, to } = rangeOf(period, today, custom)
  const [data, setData] = useState<ProfitBridge | null>(() => cache.get(`${from}|${to}`) ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const want = useRef('')

  const load = useCallback(async (f: string, t: string, force = false) => {
    const k = `${f}|${t}`
    want.current = k
    const hit = cache.get(k)
    setData(hit ?? null)
    setError(null)
    // a cache hit (or a refused period) must also clear the spinner left by a
    // slower request for another month/range, whose answer no longer resets it
    if (hit && !force) { setLoading(false); return }
    if (!f || !t || f > t) { setLoading(false); setError('Período inválido.'); return }
    setLoading(true)
    try {
      const r = await window.api.getFinanceBridge(f, t)
      cache.set(k, r)
      if (want.current === k) setData(r)
    } catch (err) {
      if (want.current === k) setError(errText(err))
    } finally {
      if (want.current === k) setLoading(false)
    }
  }, [])

  useEffect(() => { load(from, to) }, [from, to, load])

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
        <Segmented value={period} onChange={setPeriod} options={(Object.keys(PERIOD_LABEL) as Period[]).map(id => ({ id, label: PERIOD_LABEL[id] }))} />
        {period === 'custom' && (
          <>
            <input type="date" value={custom.from} max={today} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} style={{ ...input, width: 150 }} />
            <span style={{ color: '#555' }}>até</span>
            <input type="date" value={custom.to} max={today} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} style={{ ...input, width: 150 }} />
          </>
        )}
        <span style={{ color: '#666', fontSize: 12 }} title={data ? closesTitle(data) : undefined}>{periodText(data, from, to)}</span>
        <div style={{ flex: 1 }} />
        <Button onClick={() => load(from, to, true)} disabled={loading}>{loading ? 'Buscando…' : 'Atualizar'}</Button>
      </div>

      <div style={{ fontSize: 12, color: '#666', lineHeight: 1.6, marginBottom: 14 }}>
        O Opero mede o lucro dos pedidos. O crescimento real é quanto o dinheiro em seu nome mudou no período.
        Entre um e outro ficam as coisas que o Opero não vê — cada degrau abaixo é uma delas.
      </div>

      {error && <Banner color="#ef4444">Não consegui montar a ponte: {error}</Banner>}
      {!data && loading && <Loading text="Montando a ponte do lucro…" />}
      {data && (
        <>
          {data.firstSnapshot === null && (
            <Banner color="#eab308">
              Ainda não há dias fechados com o valor de cada caixa: o crescimento real não pode ser medido. O primeiro fecha às 23:50.
            </Banner>
          )}
          {data.firstSnapshot !== null && data.firstSnapshot > data.from && (
            <Banner color="#eab308">
              O valor de cada caixa só existe desde {dayMonth(data.firstSnapshot)}. O crescimento real cobre só a parte do período a partir daí,
              enquanto o lucro do Opero cobre desde {dayMonth(data.from)}: a diferença não explicada fica maior por isso.
            </Banner>
          )}
          <BridgeCard op={data.total} highlight />
          <SectionTitle>Por caixa</SectionTitle>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 28 }}>
            {data.operations.map(op => <BridgeCard key={op.key} op={op} />)}
          </div>
        </>
      )}
    </div>
  )
}

// ─── One bridge as a waterfall ────────────────────────────────────────────────

/** Unexplained is called out when it is a real share of the numbers, not cents. */
const isLarge = (op: BridgeOperation) =>
  op.unexplained !== null && Math.abs(op.unexplained) >= Math.max(50, 0.1 * Math.max(Math.abs(op.operoProfit ?? 0), Math.abs(op.realChange ?? 0)))

interface Row { label: string; detail?: string; from: number; to: number; amount: number | null; tone: 'start' | 'up' | 'down' | 'gap' | 'gapLarge' | 'end' }

function rowsOf(op: BridgeOperation): Row[] {
  const rows: Row[] = []
  let run = op.operoProfit ?? 0
  rows.push({ label: 'Lucro do Opero', from: 0, to: run, amount: op.operoProfit, tone: 'start' })
  for (const s of op.steps) {
    rows.push({ label: s.label, detail: s.detail, from: run, to: run + s.amount, amount: s.amount, tone: s.amount >= 0 ? 'up' : 'down' })
    run += s.amount
  }
  if (op.unexplained !== null && Math.abs(op.unexplained) >= 0.005) {
    rows.push({ label: 'Não explicado', from: run, to: run + op.unexplained, amount: op.unexplained, tone: isLarge(op) ? 'gapLarge' : 'gap' })
    run += op.unexplained
  }
  rows.push({ label: 'Crescimento real do dinheiro', from: 0, to: op.realChange ?? 0, amount: op.realChange, tone: 'end' })
  return rows
}

const TONE: Record<Row['tone'], string> = { start: '#3b82f6', up: '#22c55e', down: '#ef4444', gap: '#666', gapLarge: '#f59e0b', end: '#a78bfa' }

function BridgeCard({ op, highlight }: { op: BridgeOperation; highlight?: boolean }) {
  const rows = rowsOf(op)
  const ends = rows.flatMap(r => [r.from, r.to])
  const lo = Math.min(0, ...ends), hi = Math.max(0, ...ends)
  const span = hi - lo || 1
  const pos = (v: number) => ((v - lo) / span) * 100
  const large = isLarge(op)

  return (
    <div style={{ ...card, marginBottom: highlight ? 22 : 0, borderTop: highlight ? '3px solid #a78bfa' : undefined }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: highlight ? 15 : 14, fontWeight: 700, color: '#ddd' }}>{highlight ? 'Todas as caixas' : op.name}</span>
        {!highlight && op.share < 1 && <Tag color="#888">{shareLabel(op.share)}</Tag>}
        {large && <Tag color="#f59e0b">diferença não explicada grande</Tag>}
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: '#666' }}>
          Opero {op.operoProfit === null ? '—' : money(op.operoProfit)} → real{' '}
          <span style={{ color: op.realChange === null ? '#666' : upDownColor(op.realChange), fontWeight: 600 }}>
            {op.realChange === null ? 'sem histórico' : signedMoney(op.realChange)}
          </span>
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {rows.map((r, i) => {
          const a = Math.min(r.from, r.to), b = Math.max(r.from, r.to)
          const strong = r.tone === 'start' || r.tone === 'end'
          return (
            <div key={i} title={r.detail} style={{ display: 'grid', gridTemplateColumns: '230px 1fr 110px', alignItems: 'center', gap: 10, fontSize: 12 }}>
              <span style={{ color: r.tone === 'gapLarge' ? '#f59e0b' : strong ? '#ddd' : '#999', fontWeight: strong || r.tone === 'gapLarge' ? 600 : 400 }}>
                {r.tone === 'up' || r.tone === 'down' ? (r.amount !== null && r.amount < 0 ? '− ' : '+ ') : r.tone === 'end' ? '= ' : ''}{r.label}
                {r.detail && <span style={{ color: '#555', fontWeight: 400 }}> · {r.detail}</span>}
              </span>
              <div style={{ position: 'relative', height: 14, background: '#0e0e16', borderRadius: 3 }}>
                <div style={{ position: 'absolute', left: `${pos(0)}%`, top: 0, bottom: 0, width: 1, background: '#2a2a3a' }} />
                {r.amount !== null && (
                  <div style={{
                    position: 'absolute', left: `${pos(a)}%`, width: `${Math.max(0.4, pos(b) - pos(a))}%`, top: 2, bottom: 2,
                    background: TONE[r.tone] + (strong ? 'cc' : '99'), borderRadius: 2,
                  }} />
                )}
              </div>
              <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: r.amount === null ? '#555' : strong ? '#ddd' : TONE[r.tone], fontWeight: strong ? 700 : 500 }}>
                {r.amount === null ? '—' : strong ? money(r.amount) : signedMoney(r.amount)}
              </span>
            </div>
          )
        })}
      </div>
      {op.notes?.length ? (
        <div style={{ fontSize: 11, color: '#eab308', marginTop: 8, lineHeight: 1.5 }}>
          {op.notes.map((n, i) => <div key={i}>{n}</div>)}
        </div>
      ) : null}
      {op.realChange === null && (
        <div style={{ fontSize: 11, color: '#555', marginTop: 8 }}>Sem dois fechamentos com esta caixa no período: o crescimento real não pode ser medido.</div>
      )}
    </div>
  )
}
