import { useMemo, useState } from 'react'
import {
  ComposedChart, Area, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, ReferenceLine,
} from 'recharts'
import type { Certainty, FinanceSnapshot, FinanceState, SnapshotOperation } from '../../../../preload'
import { addDays } from '../../lib/portfolio'
import { money, signedMoney, moneyTick, upDownColor, dayMonth, OP_COLORS, parseAmount, FRESH_COLOR } from './format'
import { card, label, input, th, td, tdNum, thNum, SectionTitle, Banner, Button, Segmented, Tag, Chevron } from './ui'
import OperationCard, { type Act } from './OperationCard'
import SupplierPaste from './SupplierPaste'

/**
 * Visão: the money in the owner's name now, how it moved, and box by box
 * where it sits. Every number comes from the server's FinanceState; this
 * screen only arranges it.
 */

type ChangePeriod = '7d' | '30d' | 'mtd'
const CHANGE_LABEL: Record<ChangePeriod, string> = { '7d': '7 dias', '30d': '30 dias', mtd: 'Este mês' }
type ChartRange = 'all' | '90' | '30'

export default function Overview({ s, act, busy, onOpenBridge }: { s: FinanceState; act: Act; busy: boolean; onOpenBridge: () => void }) {
  const lines = s.operations.flatMap(o => o.lines)
  const behind = lines.filter(l => l.freshness === 'stale' || l.freshness === 'missing')
  const failing = lines.filter(l => l.error)
  const colors = useMemo(() => opColors(s), [s])

  return (
    <div>
      <Hero s={s} onOpenBridge={onOpenBridge} />

      {(behind.length > 0 || failing.length > 0) && (
        <Banner color="#eab308">
          {behind.length > 0 && <>Sem leitura recente: {behind.map(l => l.name).join(', ')}. </>}
          {failing.length > 0 && <>Com erro na última leitura: {failing.map(l => l.name).join(', ')} (o valor é o último bom).</>}
        </Banner>
      )}
      <MetaWarnings s={s} />

      <HistoryChart s={s} colors={colors} />
      <BoxChange s={s} colors={colors} />

      <div style={{ marginBottom: 28 }}>
        <SectionTitle right={<SupplierPaste act={act} busy={busy} />}>Caixas — onde o dinheiro está</SectionTitle>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {s.operations.map(op => (
            <OperationCard key={op.key} op={op} color={colors[op.key] ?? '#555'} totalMine={s.totals.total} act={act} busy={busy} />
          ))}
        </div>
      </div>

      <Entries s={s} act={act} busy={busy} />
      <Goals guaranteed={s.totals.guaranteed} />
    </div>
  )
}

/** One colour per operation key, current ones first, then any only in history. */
function opColors(s: FinanceState): Record<string, string> {
  const keys = s.operations.map(o => o.key)
  for (const h of s.history) for (const o of h.operations ?? []) if (!keys.includes(o.key)) keys.push(o.key)
  return Object.fromEntries(keys.map((k, i) => [k, OP_COLORS[i % OP_COLORS.length]]))
}

// ─── The main number ──────────────────────────────────────────────────────────

function Hero({ s, onOpenBridge }: { s: FinanceState; onOpenBridge: () => void }) {
  const certain = s.entries.filter(e => e.certainty === 'Certo').reduce((t, e) => t + e.amount, 0)
  const all = s.entries.reduce((t, e) => t + e.amount, 0)
  const t = s.totals
  return (
    <div style={{ display: 'flex', gap: 12, marginBottom: 16, alignItems: 'stretch', flexWrap: 'wrap' }}>
      <div style={{
        background: 'linear-gradient(135deg, #0c1a0f 0%, #0f1318 70%)', border: '1px solid #22c55e1a', borderRadius: 14,
        padding: '18px 22px', flex: '2 1 320px',
      }}>
        <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: 1.6, textTransform: 'uppercase', color: '#22c55e88', marginBottom: 6 }}>
          Dinheiro em seu nome agora
        </div>
        <div style={{ fontSize: 40, fontWeight: 900, letterSpacing: -1.5, lineHeight: 1, color: t.total >= 0 ? '#22c55e' : '#ef4444', fontVariantNumeric: 'tabular-nums' }}>
          {money(t.total)}
        </div>
        <div style={{ fontSize: 11, color: '#555', marginTop: 8, lineHeight: 1.6 }}>
          Soma da sua parte de cada caixa, já descontando o que o fornecedor e o Meta ainda vão cobrar
          {Math.abs(t.metaMine) > 0.005 && <> (Meta: {money(Math.abs(t.metaMine))})</>}.
        </div>
        <button onClick={onOpenBridge} style={{ background: 'none', border: 'none', padding: 0, marginTop: 8, color: '#60a5fa', fontSize: 12, cursor: 'pointer' }}>
          Por que o lucro do Opero é maior que o crescimento real? →
        </button>
      </div>
      <div style={{ ...card, flex: '1 1 200px', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <div style={label}>Garantido</div>
        <div style={{ fontSize: 24, fontWeight: 800, color: '#60a5fa', marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>{money(t.guaranteed)}</div>
        <div style={{ fontSize: 11, color: '#444', marginTop: 4 }}>+ a receber certo ({signedMoney(certain)})</div>
      </div>
      <div style={{ ...card, flex: '1 1 200px', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
        <div style={label}>Projeção</div>
        <div style={{ fontSize: 24, fontWeight: 800, color: '#a78bfa', marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>{money(t.projection)}</div>
        <div style={{ fontSize: 11, color: '#444', marginTop: 4 }}>+ tudo a receber e a pagar ({signedMoney(all)})</div>
      </div>
    </div>
  )
}

function MetaWarnings({ s }: { s: FinanceState }) {
  if (!s.metaError && !s.metaUnread.length && !s.metaUnassigned.length) return null
  return (
    <Banner color="#f97316">
      {s.metaError && <div>Meta: {s.metaError}. As linhas do Meta mostram o último valor conhecido ou nada.</div>}
      {s.metaUnread.length > 0 && (
        <div>
          Contas de anúncio que nenhum token leu (fora da soma): {s.metaUnread.map(u => `${u.store} · ${u.accountId} (${u.reason})`).join('; ')}.
        </div>
      )}
      {s.metaUnassigned.length > 0 && (
        <div>
          Gasto no Meta de lojas fora de qualquer caixa (não descontado): {s.metaUnassigned.map(u => `${u.store} ${money(u.owedUsd)}`).join('; ')}.
        </div>
      )}
    </Banner>
  )
}

// ─── History ──────────────────────────────────────────────────────────────────

/**
 * The closed days, with today's live numbers as the last point: a snapshot of
 * today may be hours old, the state is not.
 */
function historyWithToday(s: FinanceState): FinanceSnapshot[] {
  const live: FinanceSnapshot = {
    date: s.today, total: s.totals.total, guaranteed: s.totals.guaranteed, projection: s.totals.projection, metaOwed: s.totals.metaMine,
    operations: s.operations.map(o => ({ key: o.key, name: o.name, share: o.share, gross: o.gross, mine: o.mine })),
    source: 'live', note: '',
  }
  const past = s.history.filter(h => h.date < s.today)
  const todayNote = s.history.find(h => h.date === s.today)?.note ?? ''
  return [...past, { ...live, note: todayNote }]
}

function HistoryChart({ s, colors }: { s: FinanceState; colors: Record<string, string> }) {
  const [range, setRange] = useState<ChartRange>('all')
  const points = useMemo(() => historyWithToday(s), [s])
  const from = range === 'all' ? '' : addDays(s.today, -Number(range))
  const shown = points.filter(p => p.date >= from)
  const firstOps = shown.findIndex(p => p.operations !== null)
  // Every key that appears in the window, current boxes first.
  const keys: { key: string; name: string }[] = s.operations.map(o => ({ key: o.key, name: o.name }))
  for (const p of shown) for (const o of p.operations ?? []) if (!keys.some(k => k.key === o.key)) keys.push({ key: o.key, name: o.name })

  const data = shown.map((p, i) => {
    const row: Record<string, number | string | null> = { date: p.date, total: p.total, projection: Number.isFinite(p.projection) ? p.projection : null, note: p.note }
    for (const k of keys) {
      // before the first day with boxes there is only the total: a gap, not a zero
      row[k.key] = firstOps >= 0 && i >= firstOps && p.operations ? (p.operations.find(o => o.key === k.key)?.mine ?? 0) : null
    }
    return row
  })
  const firstOpsDate = firstOps >= 0 ? shown[firstOps].date : null

  return (
    <div style={{ ...card, marginBottom: 16 }}>
      <SectionTitle right={<Segmented value={range} onChange={setRange} options={[{ id: 'all', label: 'Tudo' }, { id: '90', label: '90 dias' }, { id: '30', label: '30 dias' }]} />}>
        Evolução — total, projeção e cada caixa
      </SectionTitle>
      {data.length < 2 ? (
        <div style={{ color: '#555', fontSize: 12, padding: '20px 0' }}>Ainda não há dias fechados para desenhar.</div>
      ) : (
        <ResponsiveContainer width="100%" height={260}>
          <ComposedChart data={data} stackOffset="sign" margin={{ left: 6, right: 16, top: 6, bottom: 0 }}>
            <CartesianGrid stroke="#1a1a26" vertical={false} />
            <XAxis dataKey="date" tickFormatter={(d: string) => dayMonth(d)} tick={{ fill: '#555', fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={24} />
            <YAxis tickFormatter={moneyTick} tick={{ fill: '#555', fontSize: 11 }} axisLine={false} tickLine={false} width={56} />
            <ReferenceLine y={0} stroke="#2a2a3a" />
            <Tooltip
              contentStyle={{ background: '#13131c', border: '1px solid #1e1e2a', borderRadius: 8, fontSize: 12 }}
              labelStyle={{ color: '#888' }}
              labelFormatter={(d: string) => {
                const n = data.find(r => r.date === d)?.note
                return `${dayMonth(d)}${d === s.today ? ' (agora)' : ''}${n ? ` — ${n}` : ''}`
              }}
              formatter={(v: number, name: string) => [money(v), name]}
            />
            {keys.map(k => (
              <Area key={k.key} type="monotone" dataKey={k.key} name={k.name} stackId="ops"
                stroke={colors[k.key] ?? '#555'} fill={colors[k.key] ?? '#555'} fillOpacity={0.25} strokeWidth={1} isAnimationActive={false} />
            ))}
            <Line type="monotone" dataKey="projection" name="Projeção (total + entradas)" stroke="#a78bfa" strokeWidth={1.5} strokeDasharray="5 4" dot={false} connectNulls isAnimationActive={false} />
            <Line type="monotone" dataKey="total" name="Total (seu)" stroke="#fff" strokeWidth={2} dot={data.length < 40 ? { r: 2 } : false} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      )}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8, fontSize: 11, color: '#666' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 14, borderTop: '2px solid #fff' }} />Total</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 14, borderTop: '1.5px dashed #a78bfa' }} />Projeção</span>
        {keys.map(k => (
          <span key={k.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: colors[k.key] ?? '#555' }} />{k.name}
          </span>
        ))}
      </div>
      {firstOpsDate && shown[0] && firstOpsDate > shown[0].date && (
        <div style={{ fontSize: 11, color: '#555', marginTop: 6 }}>
          Antes de {dayMonth(firstOpsDate)} só existe o total (registros do Opero Finance antigo): as caixas começam nesse dia.
        </div>
      )}
    </div>
  )
}

// ─── Which box grew ───────────────────────────────────────────────────────────

/** The day whose close is the starting point of the period. */
function startDay(period: ChangePeriod, today: string): string {
  if (period === '7d') return addDays(today, -7)
  if (period === '30d') return addDays(today, -30)
  return addDays(`${today.slice(0, 7)}-01`, -1)
}

const lastAtOrBefore = (list: FinanceSnapshot[], day: string) => {
  let hit: FinanceSnapshot | null = null
  for (const h of list) if (h.date <= day) hit = h
  return hit
}

function BoxChange({ s, colors }: { s: FinanceState; colors: Record<string, string> }) {
  const [period, setPeriod] = useState<ChangePeriod>('7d')
  const start = startDay(period, s.today)
  const closed = s.history.filter(h => h.date < s.today)
  const withOps = closed.filter(h => h.operations !== null)
  // The boxes' starting point: the close of the start day, or the first day
  // that has boxes when the history per box began later.
  const opsBase = lastAtOrBefore(withOps, start) ?? withOps[0] ?? null
  const totalBase = lastAtOrBefore(closed, start) ?? closed[0] ?? null
  const late = opsBase !== null && opsBase.date > start

  const rows = useMemo(() => {
    if (!opsBase?.operations) return []
    const base = new Map<string, SnapshotOperation>(opsBase.operations.map(o => [o.key, o]))
    const out = s.operations.map(o => ({ key: o.key, name: o.name, now: o.mine, change: o.mine - (base.get(o.key)?.mine ?? 0), isNew: !base.has(o.key) }))
    for (const b of opsBase.operations) {
      if (!s.operations.some(o => o.key === b.key)) out.push({ key: b.key, name: `${b.name} (saiu)`, now: 0, change: -b.mine, isNew: false })
    }
    return out.sort((a, b) => b.change - a.change)
  }, [s, opsBase])

  const max = Math.max(1, ...rows.map(r => Math.abs(r.change)))
  const opsSum = rows.reduce((t, r) => t + r.change, 0)
  const totalChange = totalBase ? s.totals.total - totalBase.total : null

  return (
    <div style={{ ...card, marginBottom: 24 }}>
      <SectionTitle right={<Segmented value={period} onChange={setPeriod} options={(['7d', '30d', 'mtd'] as ChangePeriod[]).map(id => ({ id, label: CHANGE_LABEL[id] }))} />}>
        Quem cresceu e quem puxou para baixo
      </SectionTitle>
      {!opsBase ? (
        <div style={{ color: '#555', fontSize: 12 }}>
          Ainda não há um dia fechado com o valor de cada caixa. O primeiro fecha hoje às 23:50.
          {totalChange !== null && totalBase && <> Total desde {dayMonth(totalBase.date)}: <span style={{ color: upDownColor(totalChange) }}>{signedMoney(totalChange)}</span>.</>}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 12 }}>
            <span style={{ fontSize: 22, fontWeight: 800, color: upDownColor(opsSum), fontVariantNumeric: 'tabular-nums' }}>{signedMoney(opsSum)}</span>
            <span style={{ fontSize: 12, color: '#555' }}>desde o fechamento de {dayMonth(opsBase.date)}</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {rows.map(r => (
              <div key={r.key} style={{ display: 'grid', gridTemplateColumns: '160px 1fr 1fr 110px', alignItems: 'center', gap: 8, fontSize: 12 }}>
                <span style={{ color: '#bbb', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: colors[r.key] ?? '#555', flexShrink: 0 }} />
                  {r.name}{r.isNew && <Tag color="#888">nova</Tag>}
                </span>
                {/* negative half grows leftwards from the middle, positive half rightwards */}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  {r.change < 0 && <div style={{ height: 10, width: `${(Math.abs(r.change) / max) * 100}%`, background: '#ef4444aa', borderRadius: '3px 0 0 3px' }} />}
                </div>
                <div>
                  {r.change > 0 && <div style={{ height: 10, width: `${(r.change / max) * 100}%`, background: '#22c55eaa', borderRadius: '0 3px 3px 0' }} />}
                </div>
                <span style={{ textAlign: 'right', color: upDownColor(r.change), fontVariantNumeric: 'tabular-nums' }}>{signedMoney(r.change)}</span>
              </div>
            ))}
          </div>
          {late && (
            <div style={{ fontSize: 11, color: '#555', marginTop: 10 }}>
              O valor por caixa só existe desde {dayMonth(opsBase.date)}: a variação de cada caixa conta a partir daí, não de {dayMonth(start)}.
              {totalChange !== null && totalBase && <> O total, que tem histórico mais longo, variou <span style={{ color: upDownColor(totalChange) }}>{signedMoney(totalChange)}</span> desde {dayMonth(totalBase.date)}.</>}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ─── A receber / a pagar ──────────────────────────────────────────────────────

const certaintyColor: Record<Certainty, string> = { Certo: '#22c55e', Provável: '#eab308', Incerto: '#f97316' }

function Entries({ s, act, busy }: { s: FinanceState; act: Act; busy: boolean }) {
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ description: '', amount: '', date: '', certainty: 'Certo' as Certainty, note: '' })
  const [bad, setBad] = useState<string | null>(null)
  const certain = s.entries.filter(e => e.certainty === 'Certo').reduce((t, e) => t + e.amount, 0)
  const all = s.entries.reduce((t, e) => t + e.amount, 0)

  const add = async () => {
    const amount = parseAmount(form.amount)
    if (amount === null) { setBad('Valor não é um número.'); return }
    const ok = await act({ action: 'addEntry', description: form.description, amount, date: form.date, certainty: form.certainty, note: form.note })
    if (!ok) return
    setForm({ description: '', amount: '', date: '', certainty: 'Certo', note: '' })
    setBad(null)
    setAdding(false)
  }

  return (
    <div style={{ marginBottom: 28 }}>
      <SectionTitle right={<Button onClick={() => setAdding(v => !v)}>{adding ? 'Cancelar' : '+ Adicionar'}</Button>}>
        A receber e a pagar <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, color: '#444' }}>— negativo é a pagar</span>
      </SectionTitle>

      {adding && (
        <div style={{ ...card, marginBottom: 10, display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr 2fr', gap: 8, alignItems: 'end' }}>
          {([
            { l: 'Descrição', f: 'description', type: 'text' },
            { l: 'Valor ($)', f: 'amount', type: 'text' },
            { l: 'Data', f: 'date', type: 'date' },
          ] as const).map(x => (
            <div key={x.f}>
              <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>{x.l}</div>
              <input type={x.type} value={form[x.f]} onChange={e => { setForm(p => ({ ...p, [x.f]: e.target.value })); setBad(null) }} style={{ ...input, width: '100%' }} />
            </div>
          ))}
          <div>
            <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>Certeza</div>
            <select value={form.certainty} onChange={e => setForm(p => ({ ...p, certainty: e.target.value as Certainty }))} style={{ ...input, width: '100%' }}>
              {(['Certo', 'Provável', 'Incerto'] as const).map(c => <option key={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>Nota</div>
            <input value={form.note} onChange={e => setForm(p => ({ ...p, note: e.target.value }))} style={{ ...input, width: '100%' }} />
          </div>
          <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 10 }}>
            <Button tone="green" onClick={add} disabled={busy || !form.description.trim() || !form.amount.trim()}>Salvar entrada</Button>
            {bad && <span style={{ color: '#ef4444', fontSize: 12 }}>{bad}</span>}
          </div>
        </div>
      )}

      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid #1e1e2a' }}>
              <th style={th}>Descrição</th><th style={thNum}>Valor</th><th style={th}>Data</th><th style={th}>Certeza</th><th style={th}>Nota</th><th style={th} />
            </tr>
          </thead>
          <tbody>
            {s.entries.length === 0 && <tr><td colSpan={6} style={{ ...td, color: '#555' }}>Nada a receber ou a pagar.</td></tr>}
            {s.entries.map(e => (
              <tr key={e.id} style={{ borderBottom: '1px solid #0e0e18' }}>
                <td style={{ ...td, color: '#ddd' }}>{e.description}</td>
                <td style={{ ...tdNum, color: e.amount >= 0 ? '#22c55e' : '#ef4444', fontWeight: 600 }}>{money(e.amount)}</td>
                <td style={{ ...td, color: '#888' }}>{e.date ? dayMonth(e.date) + '/' + e.date.slice(0, 4) : '—'}</td>
                <td style={td}><Tag color={certaintyColor[e.certainty]}>{e.certainty}</Tag></td>
                <td style={{ ...td, color: '#555', fontSize: 12 }}>{e.note || '—'}</td>
                <td style={{ ...td, textAlign: 'right' }}>
                  <button
                    onClick={() => { if (window.confirm(`Remover "${e.description}"?`)) act({ action: 'removeEntry', entryId: e.id }) }}
                    disabled={busy} title="Remover entrada"
                    style={{ background: 'none', border: 'none', color: '#444', cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 2 }}
                    onMouseEnter={ev => (ev.currentTarget.style.color = '#ef4444')}
                    onMouseLeave={ev => (ev.currentTarget.style.color = '#444')}
                  >×</button>
                </td>
              </tr>
            ))}
            <tr style={{ background: '#0e0e18' }}>
              <td style={{ ...td, color: '#888', fontWeight: 600 }}>Total</td>
              <td style={{ ...tdNum, color: all >= 0 ? '#22c55e' : '#ef4444', fontWeight: 700 }}>{money(all)}</td>
              <td colSpan={4} style={{ ...td, color: '#555', fontSize: 12 }}>Certo: {money(certain)} · Prováveis + incertos: {money(all - certain)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ─── Goals (kept from the old screen) ─────────────────────────────────────────

const GOALS = [
  { emoji: '🛡️', label: 'Reserva sólida', target: 30000, desc: '+1 ano de vida coberto' },
  { emoji: '🚗', label: 'Zona do carro', target: 50000, desc: 'Carro de ~$35-40k possível' },
  { emoji: '💯', label: 'Primeiros $100k', target: 100000, desc: 'Marco psicológico — juros pesam' },
  { emoji: '🏡', label: 'Casa em Portugal', target: 200000, desc: 'Casa no interior à vista' },
  { emoji: '🌱', label: 'Semi-independência', target: 350000, desc: 'Renda passiva cobre metade dos gastos' },
  { emoji: '🕊️', label: 'Independência financeira', target: 600000, desc: 'Renda passiva $2k/mês para sempre' },
  { emoji: '🏆', label: 'Independência confortável', target: 750000, desc: 'Renda passiva $2.5k/mês — sem trabalhar' },
]

function Goals({ guaranteed }: { guaranteed: number }) {
  const [open, setOpen] = useState(false)
  const next = GOALS.find(g => guaranteed < g.target)
  return (
    <div style={{ marginBottom: 28 }}>
      <div onClick={() => setOpen(v => !v)} style={{ ...label, cursor: 'pointer', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
        <Chevron open={open} /> Metas — régua: garantido ({money(guaranteed)})
        {next && !open && <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, color: '#555' }}> · próxima: {next.label}, faltam {money(next.target - guaranteed)}</span>}
      </div>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {GOALS.map(g => {
            const pct = Math.max(0, Math.min((guaranteed / g.target) * 100, 100))
            const done = guaranteed >= g.target
            return (
              <div key={g.label} style={{ ...card, padding: '10px 16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ color: done ? '#22c55e' : '#ccc', fontWeight: 600, fontSize: 13 }}>{g.emoji} {g.label}</span>
                  <span style={{ fontSize: 12, color: done ? '#22c55e' : '#888' }}>
                    {money(g.target)}{!done && <span style={{ color: '#444', marginLeft: 8 }}>faltam {money(g.target - guaranteed)}</span>}
                  </span>
                </div>
                <div style={{ height: 5, background: '#1e1e2a', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${pct}%`, background: done ? FRESH_COLOR.ok : 'linear-gradient(90deg, #3b82f6, #8b5cf6)' }} />
                </div>
                {!done && <div style={{ fontSize: 11, color: '#444', marginTop: 4 }}>{g.desc}</div>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
