import { useMemo, useState, useEffect } from 'react'
import {
  AreaChart, Area, ComposedChart, Line,
  XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, ReferenceLine,
} from 'recharts'
import type { Alert, DailyPoint, Portfolio, PortfolioPeriod, PortfolioStore } from '../../../preload'
import {
  usd, addDays, daysInMonthOf, monthShort, STORE_COLORS, readPortfolio, resultOf, resultDelta, amountDelta,
  adSpendDelta, roasDelta, channelRoas, adChannelOf, ROAS_SUB, readablePct, hasComparison, isIdle,
  usdAuto, joinNames, isEarly, asPhoneShows,
  freshestAge, agoText, type Delta, type PortfolioReading,
} from '../lib/portfolio'
import { useLive } from '../lib/useLive'

/**
 * Início. Every number here is the phone's (/api/mobile): the server says what
 * "hoje", "7 dias" or "este mês" cover on its calendar, what they are compared
 * with, and which stores the total sums. This screen only draws them.
 */

// ─── Constants ────────────────────────────────────────────────────────────────

type PeriodKey = 'today' | '7d' | '30d' | 'mtd' | '90d'
const PERIODS: PeriodKey[] = ['today', '7d', '30d', 'mtd', '90d']
const PERIOD_LABELS: Record<PeriodKey, string> = {
  today: 'Hoje', '7d': '7 dias', '30d': '30 dias', mtd: 'Este mês', '90d': '90 dias',
}
const FULL_MONTHS = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                     'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro']
const DAYS_PT = ['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado']
/** The 50% share: it halves amounts, never margins or percentages. */
const SPLIT_SHARE = 0.5

interface HomeData {
  p: Record<PeriodKey | 'yesterday' | 'lastmonth', Portfolio>
  alerts: Alert[]
  /** Each store's own day series over the 90 days and today. */
  daily: Record<string, DailyPoint[]>
}

async function loadHome(): Promise<HomeData> {
  const periods: (PeriodKey | 'yesterday' | 'lastmonth')[] = [...PERIODS, 'yesterday', 'lastmonth']
  const [answers, alerts] = await Promise.all([
    Promise.all(periods.map(period => window.api.getPortfolio({ period: period as PortfolioPeriod }))),
    window.api.getAlerts().catch(() => [] as Alert[]),
  ])
  const p = Object.fromEntries(periods.map((k, i) => [k, answers[i]])) as HomeData['p']
  // Store lines and sparklines only: a store whose series fails loses its
  // line, not the screen.
  const from = p['90d'].range.from
  // Through the latest store calendar: Tokyo's today is ahead of Brazil's.
  const to = p.today.stores.reduce((m, s) => (s.storeToday > m ? s.storeToday : m), p.today.anchorToday)
  const series = await Promise.allSettled(p['90d'].stores.map(s => window.api.getDailyRange(s.id, from, to)))
  const daily: Record<string, DailyPoint[]> = {}
  p['90d'].stores.forEach((s, i) => { const r = series[i]; daily[s.id] = r.status === 'fulfilled' ? r.value : [] })
  return { p, alerts, daily }
}

const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite' }

/** A store's own result: profit with costs, revenue − ads without. */
const storeResult = (s: PortfolioStore) => resultOf(s.totals, s.configured)
const storeBase = (p: Portfolio, s: PortfolioStore) =>
  hasComparison(p) && s.comparison.included ? resultOf(s.comparison.totals, s.configured) : null
/** The percentage the phone would print for a store, or null where it prints none. */
const storeChange = (p: Portfolio, s: PortfolioStore): number | null => readablePct(storeResult(s), storeBase(p, s))
/** A store's profit pill; none for a store with nothing in either window. */
const storeDelta = (p: Portfolio, s: PortfolioStore, k: number): Delta | null => {
  const prev = storeBase(p, s)
  if (isIdle(s.totals) && (prev === null || isIdle(s.comparison.totals))) return null
  return resultDelta(storeResult(s) * k, prev === null ? null : prev * k, k)
}

/** "↑ 12%", "↓ $340 a menos", "era $120". */
const arrowText = (d: Delta | null) =>
  d === null ? '' : d.dir === null ? d.text : `${d.dir === 'up' ? '↑' : d.dir === 'down' ? '↓' : '→'} ${d.text}`

/** Stable colour per store, in the order the server lists them. */
function colorMap(p: Portfolio): Record<string, string> {
  return Object.fromEntries(p.stores.map((s, i) => [s.id, STORE_COLORS[i % STORE_COLORS.length]]))
}

// ─── Narrative / Insights ─────────────────────────────────────────────────────

function completeDays(p: Portfolio) {
  // Days before today on the server's calendar: today is still running.
  const days = p.daily.filter(d => d.date < p.anchorToday)
  return { n: days.length, profit: days.reduce((s, d) => s + d.operatingProfit, 0) }
}

function buildBriefing(d: HomeData, k: number): string[] {
  const lines: string[] = []
  const today = d.p.today
  const t = readPortfolio(today)

  if (t.totals.orders === 0) {
    lines.push('Nenhum pedido registrado hoje ainda.')
  } else {
    const delta = resultDelta(resultOf(t.like, t.withCosts) * k, t.cmp ? resultOf(t.cmp, t.withCosts) * k : null, k)
    const vs = delta ? ` — ${arrowText(delta)} ${today.comparison.short}` : ''
    lines.push(`Hoje: ${t.totals.orders} pedido${t.totals.orders !== 1 ? 's' : ''} e ${usd(resultOf(t.totals, t.withCosts) * k, 2)} de lucro até agora${vs}.`)
  }

  const w = d.p['7d']
  const wr = readPortfolio(w)
  if (wr.totals.orders > 0) {
    const delta = resultDelta(resultOf(wr.like, wr.withCosts) * k, wr.cmp ? resultOf(wr.cmp, wr.withCosts) * k : null, k)
    lines.push(`Últimos 7 dias (${w.rangeLabel}): ${usd(resultOf(wr.totals, wr.withCosts) * k)} de lucro${delta ? ` — ${arrowText(delta)} ${w.comparison.short}` : ''}.`)
  }

  const best = [...wr.judged].sort((a, b) => storeResult(b) - storeResult(a))[0]
  if (wr.judged.length > 1 && best && storeResult(best) > 0) {
    const ch = storeChange(w, best)
    const chStr = ch !== null ? ` (${ch >= 0 ? '↑' : '↓'}${Math.abs(ch).toFixed(0)}% ${w.comparison.short})` : ''
    lines.push(`${best.name} liderou com ${usd(storeResult(best) * k)}${chStr}.`)
  }

  // The projection divides only finished days: today's few hours over a
  // whole day's count of days added ~$5k to the month.
  const m = d.p.mtd
  const cd = completeDays(m)
  if (cd.n > 0) {
    const avg = cd.profit / cd.n
    const proj = avg * daysInMonthOf(m.anchorToday)
    lines.push(
      `Em ${cd.n} dia${cd.n !== 1 ? 's' : ''} completo${cd.n !== 1 ? 's' : ''} de ${monthShort(m.anchorToday)}: ${usd(cd.profit * k)} de lucro (${usd(avg * k)}/dia). Projeção para o mês: ${usd(proj * k)}.`
    )
  }
  return lines
}

interface Insight { type: 'positive' | 'warning' | 'info'; text: string }

function generateInsights(d: HomeData, k: number): Insight[] {
  const insights: Insight[] = []
  const w = d.p['7d']
  const wr = readPortfolio(w)

  // 1. Store week-over-week changes (stores with a base only)
  const changes = wr.judged.map(s => ({ s, ch: storeChange(w, s) })).filter(x => x.ch !== null) as { s: PortfolioStore; ch: number }[]
  changes.sort((a, b) => b.ch - a.ch)
  const up = changes.find(x => x.ch > 5)
  const down = [...changes].reverse().find(x => x.ch < -5)
  if (up) insights.push({ type: 'positive', text: `${up.s.name} cresceu ${up.ch.toFixed(0)}% no lucro ${w.comparison.short}.` })
  if (down) insights.push({ type: 'warning', text: `${down.s.name} caiu ${Math.abs(down.ch).toFixed(0)}% no lucro ${w.comparison.short} — vale investigar.` })

  // 2. ROAS on the phone's channel (Meta, or Meta + Shopify), same channel on both sides
  for (const s of wr.judged) {
    if (!s.comparison.included || !hasComparison(w)) continue
    if (adChannelOf(s.totals) !== adChannelOf(s.comparison.totals)) continue
    const cur = channelRoas(s.totals); const prev = channelRoas(s.comparison.totals)
    if (cur === null || prev === null || prev <= 0) continue
    const ch = ((cur - prev) / prev) * 100
    if (ch < -20) insights.push({ type: 'warning', text: `ROAS de ${s.name} caiu de ${prev.toFixed(1)}x para ${cur.toFixed(1)}x nos últimos 7 dias.` })
    else if (ch > 20) insights.push({ type: 'positive', text: `ROAS de ${s.name} subiu de ${prev.toFixed(1)}x para ${cur.toFixed(1)}x nos últimos 7 dias.` })
  }

  // 3. This month's daily average vs last month's: finished days only (this
  //    month minus today, store by store, from the engine's own totals) and
  //    the same stores on both sides — a store that opened mid-month would make
  //    last month look smaller than it was.
  const m = d.p.mtd; const lm = d.p.lastmonth; const td = d.p.today
  const fullMonth = (s: PortfolioStore) => s.firstOrderDate !== null && s.firstOrderDate <= lm.range.from
  const mr = readPortfolio(m)
  const lmr = readPortfolio(lm)
  const same = mr.judged.filter(s => fullMonth(s) && lmr.judged.some(x => x.id === s.id))
  const days = m.daily.filter(x => x.date < m.anchorToday).length
  if (same.length > 0 && days > 1) {
    const finished = same.reduce((sum, s) => {
      const t = td.stores.find(x => x.id === s.id)
      return sum + storeResult(s) - (t ? storeResult(t) : 0)
    }, 0)
    const curAvg = finished / days
    const prevAvg = lmr.judged.filter(x => same.some(s => s.id === x.id)).reduce((sum, x) => sum + storeResult(x), 0) / daysInMonthOf(lm.range.from)
    if (prevAvg > 0) {
      const ch = ((curAvg - prevAvg) / prevAvg) * 100
      const cur = monthShort(m.anchorToday); const prev = monthShort(lm.range.from)
      const note = same.length < mr.judged.filter(s => !isIdle(s.totals)).length ? ' (mesmas lojas)' : ''
      if (ch > 10) insights.push({ type: 'positive', text: `Média diária de ${cur} (${usd(curAvg * k)}/dia) está ${ch.toFixed(0)}% acima da média de ${prev}${note}.` })
      else if (ch < -10) insights.push({ type: 'warning', text: `Média diária de ${cur} (${usd(curAvg * k)}/dia) está ${Math.abs(ch).toFixed(0)}% abaixo da média de ${prev}${note} — ritmo caindo.` })
    }
  }

  // 4. Today already beats every day of the last 30
  const t = readPortfolio(d.p.today)
  const todayProfit = resultOf(t.totals, t.withCosts)
  const best30 = Math.max(...d.p['30d'].daily.map(x => x.operatingProfit), -Infinity)
  if (todayProfit > 0 && todayProfit > best30)
    insights.push({ type: 'positive', text: `Hoje já é o dia mais lucrativo dos últimos 30 dias com ${usd(todayProfit * k)}.` })

  // 5. A store that sells every week has no order today (from midday on:
  //    at 01:00 every store "has no order today").
  if (new Date().getHours() >= 12) {
    const sellsWeekly = new Set(w.stores.filter(s => s.totals.orders > 0).map(s => s.id))
    d.p.today.stores.filter(s => s.totals.orders === 0 && sellsWeekly.has(s.id))
      .forEach(s => insights.push({ type: 'warning', text: `${s.name}: nenhum pedido hoje ainda.` }))
  }

  // 6. Ad spend with a loss
  wr.judged.forEach(s => {
    if (s.totals.adSpend > 0 && storeResult(s) < 0)
      insights.push({ type: 'warning', text: `${s.name} gastou ${usd(s.totals.adSpend)} em anúncios e teve prejuízo de ${usd(storeResult(s) * k)} nos últimos 7 dias.` })
  })

  // 7. Who is out of the sum
  if (wr.excluded.length)
    insights.push({ type: 'info', text: `${wr.excluded.map(s => s.name).join(', ')} fica${wr.excluded.length > 1 ? 'm' : ''} fora da soma: sem custos configurados no Opero.` })

  return insights.slice(0, 7)
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function Pill({ delta, size = 'md', neutral = false }: { delta: Delta | null; size?: 'sm' | 'md'; neutral?: boolean }) {
  if (!delta) return null
  // Spend going up is neither good nor bad on its own: no green, no red.
  const color = neutral || delta.neutral || delta.dir === null ? '#888' : delta.dir === 'up' ? '#22c55e' : delta.dir === 'down' ? '#ef4444' : '#888'
  const fs = size === 'sm' ? 10 : 11
  return (
    <span style={{ fontSize: fs, fontWeight: 700, padding: '2px 7px', borderRadius: 10, background: color + '22', color, whiteSpace: 'nowrap' }}>
      {arrowText(delta)}
    </span>
  )
}

function MorningBriefing({ lines }: { lines: string[] }) {
  if (!lines.length) return null
  return (
    <div style={{
      background: 'linear-gradient(135deg, #0a1a0c 0%, #0d1118 100%)',
      border: '1px solid #22c55e22', borderRadius: 14, padding: '20px 24px', marginBottom: 14,
    }}>
      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.6, textTransform: 'uppercase', color: '#22c55e55', marginBottom: 12 }}>
        Briefing de hoje
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {lines.map((line, i) => (
          <p key={i} style={{ margin: 0, fontSize: 14, lineHeight: 1.7, color: i === 0 ? '#ccc' : '#888' }}>{line}</p>
        ))}
      </div>
    </div>
  )
}

function KpiCard({ label, value, delta, color, sub, neutral }: { label: string; value: string; delta?: Delta | null; color?: string; sub?: string; neutral?: boolean }) {
  return (
    <div style={{ background: '#13131c', border: '1px solid #1e1e2a', borderRadius: 12, padding: '14px 16px', flex: 1, minWidth: 0 }}>
      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.1, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 19, fontWeight: 700, color: color ?? '#ccc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{value}</div>
      <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {delta !== undefined && <Pill delta={delta ?? null} size="sm" neutral={neutral} />}
        {sub && <span style={{ fontSize: 10, color: '#3a3a4a' }}>{sub}</span>}
      </div>
    </div>
  )
}

function ProfitChart({ data, period, reading, colors, k }: {
  data: HomeData; period: PeriodKey; reading: PortfolioReading; colors: Record<string, string>; k: number
}) {
  const rows = useMemo(() => {
    // "Hoje" draws the last two weeks so today has something to stand beside.
    const total = period === 'today'
      ? [...data.p['30d'].daily.slice(-13), ...data.p.today.daily]
      : data.p[period].daily
    return total.map(day => {
      const row: Record<string, number | string> = { date: day.date.slice(5).replace('-', '/'), _total: day.operatingProfit * k }
      for (const s of reading.judged) row[s.name] = (data.daily[s.id]?.find(p => p.date === day.date)?.profit ?? 0) * k
      return row
    })
  }, [data, period, reading, k])

  if (!rows.length) return <div style={{ height: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#333', fontSize: 13 }}>Sem dados</div>

  const fmtY = (v: number) => `$${Math.abs(v) >= 1000 ? (v / 1000).toFixed(0) + 'k' : v.toFixed(0)}`
  const single = reading.judged.length === 1

  return (
    <ResponsiveContainer width="100%" height={200}>
      <ComposedChart data={rows} margin={{ left: 0, right: 4, top: 4, bottom: 0 }}>
        <defs>
          <linearGradient id="pg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%"  stopColor="#22c55e" stopOpacity={0.3} />
            <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#1a1a26" vertical={false} />
        <XAxis dataKey="date" tick={{ fill: '#444', fontSize: 10 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
        <YAxis tick={{ fill: '#444', fontSize: 10 }} tickLine={false} axisLine={false} tickFormatter={fmtY} width={40} />
        <ReferenceLine y={0} stroke="#2a2a3a" />
        <Tooltip
          contentStyle={{ background: '#141417', border: '1px solid #222', borderRadius: 8, fontSize: 12 }}
          labelStyle={{ color: '#555' }}
          formatter={(v: number, name: string) => [usd(v, 2), name === '_total' ? (single ? 'Lucro' : 'Total') : name]}
        />
        <Area type="monotone" dataKey="_total" stroke="#22c55e" strokeWidth={2.5} fill="url(#pg)" dot={false} activeDot={{ r: 3 }} />
        {!single && reading.judged.map(s => (
          <Line key={s.id} type="monotone" dataKey={s.name}
            stroke={colors[s.id]} strokeWidth={1.5} dot={false} activeDot={{ r: 2 }} strokeOpacity={0.7} />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  )
}

function StoreRanking({ p, reading, colors, k }: { p: Portfolio; reading: PortfolioReading; colors: Record<string, string>; k: number }) {
  const rows = [...reading.judged].sort((a, b) => storeResult(b) - storeResult(a))
  const all = [...rows, ...reading.excluded]
  const maxAbs = Math.max(...all.map(r => Math.abs(storeResult(r) * k)), 1)
  const totalRev = reading.totals.revenue

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {all.map((s, i) => {
        const out = !reading.judged.includes(s)
        const profit = storeResult(s) * k
        const positive = profit >= 0
        const delta = storeDelta(p, s, k)
        const color = colors[s.id]
        return (
          <div key={s.id} style={{ opacity: out ? 0.6 : 1 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ width: 20, height: 20, borderRadius: '50%', background: color, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, fontWeight: 800, color: '#000', flexShrink: 0 }}>
                  {out ? '–' : i + 1}
                </div>
                <span style={{ fontSize: 13, fontWeight: 600, color: '#ddd' }}>{s.name}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Pill delta={delta} size="sm" />
                <span style={{ fontSize: 15, fontWeight: 700, color: positive ? '#22c55e' : '#ef4444' }}>
                  {positive ? '+' : ''}{usd(profit)}
                </span>
              </div>
            </div>
            <div style={{ height: 4, background: '#1a1a26', borderRadius: 2, overflow: 'hidden', marginBottom: 4 }}>
              <div style={{ height: '100%', background: positive ? color : '#ef4444', borderRadius: 2, width: `${(Math.abs(profit) / maxAbs) * 100}%`, transition: 'width 0.5s ease' }} />
            </div>
            <div style={{ display: 'flex', gap: 12, fontSize: 10, color: '#444' }}>
              <span>Receita {usd(s.totals.revenue)}</span>
              {out
                ? <span>sem custos · receita − anúncios · fora da soma</span>
                : <>
                    {s.totals.margin !== null && <span>Margem {s.totals.margin.toFixed(1)}%</span>}
                    {totalRev > 0 && <span>{(s.totals.revenue / totalRev * 100).toFixed(0)}% do total</span>}
                  </>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function StoreCard({ p, store, color, daily, k }: { p: Portfolio; store: PortfolioStore; color: string; daily: DailyPoint[]; k: number }) {
  const t = store.totals
  const c = hasComparison(p) && store.comparison.included ? store.comparison.totals : null
  const profit = storeResult(store) * k
  const delta = storeDelta(p, store, k)
  const roas = channelRoas(t)
  const channel = adChannelOf(t)
  const rDelta = roasDelta(t, c)
  const revDelta = c ? amountDelta(t.revenue, c.revenue) : null

  // The seven finished days before today, on the store's own calendar.
  const sparkData = useMemo(() => {
    const out: { d: string; v: number }[] = []
    for (let i = 7; i >= 1; i--) {
      const day = addDays(store.storeToday, -i)
      out.push({ d: day.slice(8), v: (daily.find(x => x.date === day)?.profit ?? 0) * k })
    }
    return out
  }, [daily, k, store.storeToday])

  const positive = profit >= 0
  const margin = t.margin

  return (
    <div style={{
      background: '#13131c', border: `1px solid ${color}22`, borderRadius: 14,
      padding: '18px 20px', flex: '1 1 240px', minWidth: 240,
      borderTop: `3px solid ${color}`,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, color, letterSpacing: 0.5, marginBottom: 2 }}>{store.name}</div>
          {!store.configured && <div style={{ fontSize: 10, color: '#555' }}>Sem custos · receita − anúncios</div>}
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontSize: 22, fontWeight: 800, color: positive ? '#22c55e' : '#ef4444', lineHeight: 1 }}>
            {positive ? '+' : ''}{usd(profit)}
          </div>
          <div style={{ marginTop: 3 }}><Pill delta={delta} size="sm" /></div>
        </div>
      </div>

      <div style={{ marginBottom: 14 }}>
        <ResponsiveContainer width="100%" height={50}>
          <AreaChart data={sparkData} margin={{ left: 0, right: 0, top: 2, bottom: 0 }}>
            <defs>
              <linearGradient id={`sg-${store.id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%"  stopColor={color} stopOpacity={0.4} />
                <stop offset="95%" stopColor={color} stopOpacity={0} />
              </linearGradient>
            </defs>
            <ReferenceLine y={0} stroke="#2a2a3a" />
            <Area type="monotone" dataKey="v" stroke={color} strokeWidth={1.5} fill={`url(#sg-${store.id})`} dot={false} />
            <Tooltip
              contentStyle={{ background: '#141417', border: '1px solid #222', borderRadius: 6, fontSize: 11 }}
              labelStyle={{ color: '#555' }}
              formatter={(v: number) => [usd(v, 2), 'Lucro']}
              labelFormatter={(l) => `Dia ${l}`}
            />
          </AreaChart>
        </ResponsiveContainer>
        <div style={{ fontSize: 10, color: '#333', textAlign: 'center', marginTop: 2 }}>7 dias antes de hoje</div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 16px' }}>
        {[
          { label: 'Receita', value: usd(t.revenue), delta: revDelta, color: '#ddd' },
          { label: 'Pedidos', value: String(t.orders), color: '#ddd' },
          {
            label: 'ROAS',
            value: roas !== null ? `${roas.toFixed(2)}×` : '—',
            delta: rDelta,
            color: roas === null ? '#555' : roas >= 2 ? '#22c55e' : roas >= 1 ? '#f59e0b' : '#ef4444',
            sub: channel === 'both' ? 'Meta + Shopify' : channel === 'shop' ? 'Shopify' : undefined,
          },
          {
            label: 'Margem',
            value: store.configured && margin !== null ? `${margin.toFixed(1)}%` : 'N/C',
            color: margin === null ? '#555' : margin >= 15 ? '#22c55e' : margin >= 5 ? '#f59e0b' : '#ef4444',
          },
          { label: 'Anúncios', value: usd(t.adSpend), color: '#3b82f6', sub: t.shopSpend > 0 ? `Meta ${usd(t.metaSpend)} · Shop ${usd(t.shopSpend)}` : undefined },
        ].map(m => (
          <div key={m.label}>
            <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 2 }}>{m.label}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: m.color }}>{m.value}</span>
              {'delta' in m && <Pill delta={m.delta ?? null} size="sm" />}
            </div>
            {'sub' in m && m.sub && <div style={{ fontSize: 9, color: '#3a3a4a', marginTop: 1 }}>{m.sub}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}

function InsightsPanel({ items }: { items: Insight[] }) {
  if (!items.length) return null
  const icons = { positive: '✅', warning: '⚠️', info: 'ℹ️' }
  const colors = { positive: '#22c55e', warning: '#eab308', info: '#3b82f6' }
  return (
    <div style={{ background: '#0f0f18', border: '1px solid #1e1e2a', borderRadius: 12, padding: '18px 20px' }}>
      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 12 }}>
        ⚡ Insights
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {items.map((ins, i) => (
          <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <span style={{ fontSize: 14, flexShrink: 0, lineHeight: 1.5 }}>{icons[ins.type]}</span>
            <span style={{ fontSize: 13, color: colors[ins.type], lineHeight: 1.6 }}>{ins.text}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Home() {
  const { data, at, error, busy, refresh } = useLive('home', loadHome)
  const [period, setPeriod] = useState<PeriodKey>('7d')
  const [split, setSplit] = useState(false)

  useEffect(() => {
    window.api.getState().then(s => { if (s.split50) setSplit(true) }).catch(() => null)
  }, [])

  function toggleSplit() {
    const next = !split
    setSplit(next)
    window.api.setState({ split50: next }).catch(() => null)
  }

  if (!data) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', flexDirection: 'column', gap: 12 }}>
        {error ? (
          <>
            <span style={{ color: '#ef4444', fontSize: 14 }}>Não consegui buscar os números</span>
            <span style={{ color: '#555', fontSize: 12, whiteSpace: 'pre-wrap', textAlign: 'center', maxWidth: 520 }}>{error}</span>
            <button onClick={refresh}
              style={{ marginTop: 8, padding: '6px 16px', borderRadius: 6, background: '#1e1e2a', color: '#aaa', fontSize: 12, cursor: 'pointer', border: '1px solid #2a2a3a' }}>
              Tentar novamente
            </button>
          </>
        ) : (
          <>
            <div className="spin" style={{ width: 36, height: 36 }} />
            <span style={{ color: '#555', fontSize: 13 }}>Carregando briefing...</span>
          </>
        )}
      </div>
    )
  }

  const k = split ? SPLIT_SHARE : 1
  const p = data.p[period]
  const r = readPortfolio(p)
  const colors = colorMap(data.p['90d'])
  const T = r.totals
  const L = r.like
  const P = r.cmp
  // verdict.ts: no sale and no ad spend is no result at all — "—", and the
  // base said as "era $X", never "↓ 100%".
  const blank = T.orders === 0 && T.revenue <= 0 && !(T.adSpend > 0)
  const profit = blank ? null : resultOf(T, r.withCosts) * k
  const early = isEarly(p, r)
  const phone = (d: Delta | null) => asPhoneShows(d, r, early)
  const profitDelta = blank
    ? (P ? { text: `era ${usdAuto(resultOf(P, r.withCosts) * k)}`, dir: null, neutral: true } as Delta : null)
    : phone(resultDelta(resultOf(L, r.withCosts) * k, P ? resultOf(P, r.withCosts) * k : null, k))
  const revDelta = phone(P ? amountDelta(L.revenue, P.revenue) : null)
  const ordDelta = phone(P ? amountDelta(L.orders, P.orders, false) : null)
  const roas = channelRoas(T)
  const channel = adChannelOf(T)
  const roasChange = phone(roasDelta(L, P))
  const adsDelta = phone(adSpendDelta(L.adSpend, P ? P.adSpend : null))
  // Margin is a rate: the 50% share halves the profit and the revenue alike.
  const margin = r.withCosts ? T.margin : null

  const briefing = buildBriefing(data, k)
  const insights = generateInsights(data, k)
  // The ages were measured when the answer came; they keep growing until the
  // next one, so a failed refresh cannot pass old numbers off as fresh.
  const drift = at ? Math.max(0, (Date.now() - at) / 60000) : 0
  const age0 = freshestAge(data.p.today)
  const age = { orders: age0.orders === null ? null : age0.orders + drift, ads: age0.ads === null ? null : age0.ads + drift }

  const now = new Date()
  const todayStr = `${DAYS_PT[now.getDay()]}, ${now.getDate()} de ${FULL_MONTHS[now.getMonth()]}`
  const cmpLine = !hasComparison(p) ? (p.comparison.none || 'sem comparação')
    : !P ? `sem vendas para comparar em ${p.comparison.rangeText || p.comparison.short}`
    : `${p.comparison.short}${r.newSinceCmp.length ? ` · sem ${joinNames(r.newSinceCmp.map(s => s.name))}` : ''}`

  return (
    <div style={{ height: '100%', overflowY: 'auto', padding: '20px 24px 40px', boxSizing: 'border-box' }}>

      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 18 }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, color: '#fff', letterSpacing: -0.5 }}>
            {greeting()}, Thiago 👋
          </div>
          <div style={{ fontSize: 12, color: '#555', marginTop: 2 }}>
            {todayStr} · pedidos {agoText(age.orders)} · anúncios {agoText(age.ads)}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button onClick={refresh} disabled={busy}
            title={error
              ? `Falha ao atualizar: ${error}`
              : at ? `Buscado às ${new Date(at).toLocaleTimeString('pt-BR')}` : ''}
            style={{
              display: 'flex', alignItems: 'center', gap: 6, padding: '5px 11px',
              borderRadius: 8, fontSize: 12, fontWeight: 600,
              border: `1px solid ${error ? '#ef4444' : '#1e1e2a'}`,
              background: '#0e0e16',
              color: error ? '#ef4444' : '#555',
              cursor: busy ? 'default' : 'pointer', whiteSpace: 'nowrap',
              opacity: busy ? 0.6 : 1,
            }}>
            <span style={{ fontSize: 13, lineHeight: 1, animation: busy ? 'spin 0.7s linear infinite' : undefined }}>⟳</span>
            {busy ? 'Atualizando...' : 'Atualizar'}
          </button>
          <button onClick={toggleSplit} title={split ? 'Ver lucro total' : 'Ver apenas sua parte (50%)'} style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '5px 11px',
            borderRadius: 8, fontSize: 12, fontWeight: 600,
            border: `1px solid ${split ? '#8B5CF6' : '#1e1e2a'}`,
            background: split ? 'rgba(139,92,246,0.15)' : '#0e0e16',
            color: split ? '#A78BFA' : '#555', cursor: 'pointer', whiteSpace: 'nowrap',
          }}>
            <span style={{ fontSize: 13 }}>{split ? '👤' : '👥'}</span>
            {split ? 'Minha parte (50%)' : 'Lucro total'}
          </button>
          <div style={{ display: 'flex', gap: 3, background: '#0e0e16', border: '1px solid #1e1e2a', borderRadius: 9, padding: 3 }}>
            {PERIODS.map(key => (
              <button key={key} onClick={() => setPeriod(key)} style={{
                padding: '4px 11px', borderRadius: 6, fontSize: 11, fontWeight: 600,
                background: period === key ? '#22c55e' : 'transparent',
                color: period === key ? '#000' : '#555',
                border: 'none', cursor: 'pointer', transition: 'all 0.15s', whiteSpace: 'nowrap',
              }}>
                {PERIOD_LABELS[key]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', marginBottom: 14, borderRadius: 8, fontSize: 12, background: '#1a0000', border: '1px solid #ef444433', color: '#ef4444' }}>
          <span style={{ flex: 1 }}>Não atualizou: {error}. Números de {at ? new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '—'}.</span>
          <button onClick={refresh} disabled={busy} style={{ padding: '4px 10px', borderRadius: 6, background: '#2a0a0a', color: '#ef4444', border: '1px solid #ef444455', fontSize: 12, cursor: 'pointer' }}>Tentar de novo</button>
        </div>
      )}

      <MorningBriefing lines={briefing} />

      {/* ── Hero profit + KPIs ─────────────────────────────────────────────── */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 14, alignItems: 'stretch' }}>
        <div style={{
          background: 'linear-gradient(135deg, #0c1a0f 0%, #0f1318 70%)',
          border: '1px solid #22c55e1a', borderRadius: 14, padding: '18px 22px',
          minWidth: 220, display: 'flex', flexDirection: 'column', justifyContent: 'center',
        }}>
          <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: 1.6, textTransform: 'uppercase', color: '#22c55e55', marginBottom: 6 }}>
            {r.withCosts ? 'Lucro' : 'Receita − anúncios'} · {PERIOD_LABELS[period]} · {p.rangeLabel}
          </div>
          <div style={{ fontSize: 36, fontWeight: 900, letterSpacing: -1.5, lineHeight: 1, color: profit === null ? '#555' : profit >= 0 ? '#22c55e' : '#ef4444', marginBottom: 8 }}>
            {profit === null ? '—' : `${profit >= 0 ? '+' : ''}${usdAuto(profit)}`}
          </div>
          <div><Pill delta={profitDelta} /></div>
          <div style={{ fontSize: 10, color: '#444', marginTop: 4 }}>{cmpLine}</div>
        </div>

        <div style={{ display: 'flex', gap: 10, flex: 1 }}>
          <KpiCard label="Receita" value={usd(T.revenue)} delta={revDelta} />
          <KpiCard label="Pedidos" value={String(T.orders)} delta={ordDelta} />
          <KpiCard label="Anúncios" value={usd(T.adSpend)} delta={adsDelta} color="#3b82f6" neutral
            sub={T.shopSpend > 0 ? `Meta ${usd(T.metaSpend)} · Shop ${usd(T.shopSpend)}` : undefined} />
          <KpiCard
            label="ROAS"
            value={roas !== null ? `${roas.toFixed(2)}×` : '—'}
            delta={roasChange}
            color={roas === null ? '#555' : roas >= 2 ? '#22c55e' : roas >= 1 ? '#f59e0b' : '#ef4444'}
            sub={channel ? ROAS_SUB[channel] : 'sem gasto em anúncios'}
          />
          <KpiCard
            label="Margem"
            value={margin !== null ? `${margin.toFixed(1)}%` : '—'}
            color={margin === null ? '#555' : margin >= 15 ? '#22c55e' : margin >= 5 ? '#f59e0b' : '#ef4444'}
          />
        </div>
      </div>

      {/* ── Chart + Ranking ─────────────────────────────────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 340px', gap: 12, marginBottom: 14 }}>
        <div style={{ background: '#13131c', border: '1px solid #1e1e2a', borderRadius: 12, padding: '18px 20px' }}>
          <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 12 }}>
            Lucro por dia — {period === 'today' ? 'últimos 14 dias' : PERIOD_LABELS[period]}
          </div>
          <ProfitChart data={data} period={period} reading={r} colors={colors} k={k} />
        </div>

        <div style={{ background: '#13131c', border: '1px solid #1e1e2a', borderRadius: 12, padding: '18px 20px' }}>
          <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 14 }}>
            Ranking · {PERIOD_LABELS[period]}
          </div>
          <StoreRanking p={p} reading={r} colors={colors} k={k} />
        </div>
      </div>

      {/* ── Per-store deep-dive ─────────────────────────────────────────────── */}
      {p.stores.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: '#3a3a4a', marginBottom: 10 }}>
            Lojas — {PERIOD_LABELS[period]}
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {[...r.judged, ...r.excluded].map(s => (
              <StoreCard key={s.id} p={p} store={s} color={colors[s.id]} daily={data.daily[s.id] ?? []} k={k} />
            ))}
          </div>
        </div>
      )}

      <InsightsPanel items={insights} />

      {data.alerts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          {data.alerts.map((a, i) => (
            <div key={i} style={{
              padding: '10px 14px', borderRadius: 8, fontSize: 12,
              background: a.level === 'error' ? '#1a0000' : '#1a1200',
              border: `1px solid ${a.level === 'error' ? '#ef444422' : '#eab30822'}`,
              color: a.level === 'error' ? '#ef4444' : '#eab308',
            }}>
              {a.level === 'error' ? '🔴' : '⚠️'} <strong>{a.store}</strong> — {a.message}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
