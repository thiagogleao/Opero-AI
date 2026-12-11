import { useMemo, useRef, useState } from 'react'
import {
  AreaChart, Area, LineChart, Line,
  XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, ReferenceLine, Legend
} from 'recharts'
import type { DailyPoint, Portfolio, PortfolioQuery, PortfolioStore } from '../../../preload'
import { STORE_COLORS, readPortfolio, resultOf, localIso, addDays, freshestAge, agoText, channelRoas, adChannelOf, type PortfolioReading } from '../lib/portfolio'
import { useLive } from '../lib/useLive'

/**
 * Lojas. Numbers from /api/mobile, as on the phone: "Todas" sums the stores
 * the phone sums, and one store alone is read on its own calendar (Hibikura on
 * Tokyo's). The cost cards add up to the profit: Receita − Produto − Taxas −
 * Frete e extras (shown when there are any) − Anúncios (Meta + Shop) − custos
 * fixos = Lucro. The engine's variableCosts = productCost + fees + shipping +
 * perOrderExtras (frontend/lib/engine/pnl.ts).
 */

type Period = '7d' | '30d' | '90d' | '12m'
const PERIOD_LABEL: Record<Period, string> = { '7d': '7 dias', '30d': '30 dias', '90d': '90 dias', '12m': '12 meses' }

function queryOf(period: Period, store: string): PortfolioQuery {
  const s = store === '__all__' ? undefined : store
  if (period !== '12m') return { period, store: s }
  // The API reads at most 366 days. The machine's clock is Brazil's, the
  // calendar the phone's "Todas" uses.
  const yesterday = addDays(localIso(), -1)
  return { period: 'custom', from: addDays(yesterday, -364), to: yesterday, store: s }
}

interface DashData {
  /** Always the whole portfolio: the store tabs and colours come from it. */
  all: Portfolio
  /** The selected store alone (its own calendar), or the whole again. */
  view: Portfolio
  /** Each store's own day series over the window. */
  daily: Record<string, DailyPoint[]>
}

async function loadDash(period: Period, store: string): Promise<DashData> {
  const all = await window.api.getPortfolio(queryOf(period, '__all__'))
  const view = store === '__all__' ? all : await window.api.getPortfolio(queryOf(period, store))
  const daily: Record<string, DailyPoint[]> = {}
  if (store === '__all__') {
    const series = await Promise.allSettled(all.stores.map(s => window.api.getDailyRange(s.id, all.range.from, all.range.to)))
    all.stores.forEach((s, i) => { const r = series[i]; daily[s.id] = r.status === 'fulfilled' ? r.value : [] })
  }
  return { all, view, daily }
}

function fmt(n: number, dec = 0) {
  return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })
}
const money = (n: number, dec = 0) => `${n < 0 ? '-' : ''}$${fmt(Math.abs(n), dec)}`

function fmtY(v: number) {
  if (Math.abs(v) >= 1000) return `$${(v / 1000).toFixed(0)}k`
  return `$${v.toFixed(0)}`
}

function KPI({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="card" style={{ flex: 1, minWidth: 140 }}>
      <div className="muted" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, marginTop: 6, color: color ?? 'var(--text)' }}>{value}</div>
      {sub && <div className="muted" style={{ fontSize: 12, marginTop: 3 }}>{sub}</div>}
    </div>
  )
}

// ─── Charts ───────────────────────────────────────────────────────────────────

function AllStoresChart({ view, reading, daily, colors, label }: {
  view: Portfolio; reading: PortfolioReading; daily: Record<string, DailyPoint[]>; colors: Record<string, string>; label: string
}) {
  const data = useMemo(() => view.daily.map(day => {
    const row: Record<string, number | string> = { date: day.date.slice(5), Total: day.operatingProfit }
    for (const s of reading.judged) row[s.name] = daily[s.id]?.find(p => p.date === day.date)?.profit ?? 0
    return row
  }), [view, reading, daily])

  if (!data.length) return null

  return (
    <div className="card" style={{ padding: '20px 20px 10px' }}>
      <div style={{ fontWeight: 600, marginBottom: 16 }}>Lucro diário — {label} ({view.rangeLabel})</div>
      <ResponsiveContainer width="100%" height={240}>
        <LineChart data={data} margin={{ left: 10, right: 10 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e1e2a" vertical={false} />
          <XAxis dataKey="date" tick={{ fill: '#555', fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
          <YAxis tick={{ fill: '#555', fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={fmtY} />
          <ReferenceLine y={0} stroke="#333" strokeDasharray="3 3" />
          <Tooltip
            contentStyle={{ background: '#141417', border: '1px solid #222228', borderRadius: 8, fontSize: 12 }}
            labelStyle={{ color: '#666' }}
            formatter={(v: number, name: string) => [money(v, 2), name]}
          />
          <Legend wrapperStyle={{ fontSize: 12, paddingTop: 12 }} />
          {reading.judged.map(s => (
            <Line key={s.id} type="monotone" dataKey={s.name} stroke={colors[s.id]} strokeWidth={1.5} dot={false} activeDot={{ r: 3 }} />
          ))}
          {reading.judged.length > 1 && (
            <Line type="monotone" dataKey="Total" stroke="#ffffff" strokeWidth={2} strokeDasharray="5 3" dot={false} activeDot={{ r: 3 }} />
          )}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

function StoreChart({ view, color, label }: { view: Portfolio; color: string; label: string }) {
  const data = view.daily.map(d => ({ date: d.date.slice(5), Lucro: d.operatingProfit }))
  if (!data.length) return null
  const gradId = `gProfit_${color.replace('#', '')}`

  return (
    <div className="card" style={{ padding: '20px 20px 10px' }}>
      <div style={{ fontWeight: 600, marginBottom: 16 }}>Lucro diário — {label} ({view.rangeLabel})</div>
      <ResponsiveContainer width="100%" height={220}>
        <AreaChart data={data} margin={{ left: 10, right: 10 }}>
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%"  stopColor={color} stopOpacity={0.3} />
              <stop offset="95%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e1e2a" vertical={false} />
          <XAxis dataKey="date" tick={{ fill: '#555', fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
          <YAxis tick={{ fill: '#555', fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={fmtY} />
          <ReferenceLine y={0} stroke="#333" strokeDasharray="3 3" />
          <Tooltip
            contentStyle={{ background: '#141417', border: '1px solid #222228', borderRadius: 8, fontSize: 12 }}
            labelStyle={{ color: '#666' }}
            formatter={(v: number) => [money(v, 2), 'Lucro']}
          />
          <Area type="monotone" dataKey="Lucro" stroke={color} strokeWidth={2} fill={`url(#${gradId})`} dot={false} activeDot={{ r: 3 }} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function Dashboard() {
  const [period, setPeriod] = useState<Period>('30d')
  const [activeTenant, setActiveTenant] = useState<string>('__all__')
  const { data, at, error, busy, refresh } = useLive(`dash|${period}|${activeTenant}`, () => loadDash(period, activeTenant))

  // The tabs stay while another period or store loads (or fails to).
  const lastStores = useRef<PortfolioStore[]>([])
  if (data) lastStores.current = data.all.stores
  const stores = data?.all.stores ?? lastStores.current
  const colors = useMemo(
    () => Object.fromEntries(stores.map((s, i) => [s.id, STORE_COLORS[i % STORE_COLORS.length]])),
    [stores],
  )

  const view = data?.view
  const reading = view ? readPortfolio(view) : null
  const T = reading?.totals
  const profit = T && reading ? resultOf(T, reading.withCosts) : 0
  const age = view ? freshestAge(view) : null
  const roas = T ? channelRoas(T) : null
  const channel = T ? adChannelOf(T) : null
  const extras = T ? T.shipping + T.perOrderExtras : 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Top bar */}
      <div style={{
        padding: '0 20px', height: 50, display: 'flex', alignItems: 'center',
        gap: 16, borderBottom: '1px solid var(--border)', background: 'var(--bg)',
        WebkitAppRegion: 'drag' as never, flexShrink: 0
      }}>
        <div style={{ flex: 1 }} />

        <div style={{ display: 'flex', gap: 6, WebkitAppRegion: 'no-drag' as never, flexWrap: 'wrap' }}>
          <TabBtn active={activeTenant === '__all__'} onClick={() => setActiveTenant('__all__')}>Todas</TabBtn>
          {stores.map(s => (
            <TabBtn key={s.id} active={activeTenant === s.id} onClick={() => setActiveTenant(s.id)} color={colors[s.id]}>
              {s.name}
            </TabBtn>
          ))}
        </div>

        <div style={{ width: 1, height: 20, background: 'var(--border)' }} />

        <div style={{ display: 'flex', gap: 4, WebkitAppRegion: 'no-drag' as never }}>
          {(['7d', '30d', '90d', '12m'] as Period[]).map(p => (
            <TabBtn key={p} active={period === p} onClick={() => setPeriod(p)}>{PERIOD_LABEL[p]}</TabBtn>
          ))}
        </div>

        <button
          onClick={refresh}
          disabled={busy}
          title={error ? `Falha ao atualizar: ${error}` : ''}
          style={{ padding: '4px 12px', borderRadius: 6, background: 'var(--surface2)', color: error ? 'var(--red)' : 'var(--muted)', fontSize: 12, WebkitAppRegion: 'no-drag' as never }}
        >
          {busy ? '⟳ Atualizando...' : '⟳ Atualizar'}
        </button>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: 'auto', padding: '20px' }}>
        {!data || !view || !reading || !T ? (
          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '60%', gap: 12, flexDirection: 'column' }}>
            {error ? (
              <>
                <span style={{ color: 'var(--red)' }}>Não consegui buscar os números</span>
                <span className="muted" style={{ fontSize: 12, whiteSpace: 'pre-wrap', textAlign: 'center', maxWidth: 520 }}>{error}</span>
                <button onClick={refresh} style={{ padding: '6px 16px', borderRadius: 6, background: 'var(--surface2)', color: 'var(--muted)', fontSize: 12 }}>Tentar novamente</button>
              </>
            ) : (
              <>
                <div className="spin" style={{ width: 36, height: 36 }} />
                <span className="muted">Carregando dados...</span>
              </>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {/* KPI row: these add up — Receita − Produto − Taxas − Frete e extras − Anúncios − fixos = Lucro */}
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              <KPI label={reading.withCosts ? 'Lucro' : 'Receita − anúncios'} value={money(profit, 2)}
                color={profit >= 0 ? 'var(--green)' : 'var(--red)'}
                sub={reading.withCosts && T.margin !== null ? `${T.margin.toFixed(1)}% margem` : 'sem custos configurados'} />
              <KPI label="Receita" value={money(T.revenue)} sub={`${T.orders} pedidos`} />
              <KPI label="Produto" value={money(T.productCost)}
                sub={T.orders > 0 ? `${money(T.productCost / T.orders, 2)}/pedido${T.unitSavings > 0 ? ` · já com −${money(T.unitSavings)} de desconto por volume` : ''}` : undefined} />
              <KPI label="Taxas" value={money(T.fees)} sub="Shopify e pagamento" />
              {Math.abs(extras) >= 0.005 && (
                <KPI label="Frete e extras" value={money(extras)}
                  sub={[T.shipping ? `frete ${money(T.shipping)}` : null, T.perOrderExtras ? `por pedido ${money(T.perOrderExtras)}` : null].filter(Boolean).join(' · ')} />
              )}
              <KPI label="Anúncios" value={money(T.adSpend)}
                sub={`Meta ${money(T.metaSpend)}${T.shopSpend > 0 ? ` · Shop ${money(T.shopSpend)}` : ''} · ROAS ${roas !== null ? roas.toFixed(2) : '—'}x${channel === 'both' ? ' (Meta + Shop)' : channel === 'shop' ? ' (Shop)' : ''}`} />
            </div>
            {(T.adjustments > 0 || T.fixedCosts > 0) && (
              <div className="muted" style={{ fontSize: 12, marginTop: -8 }}>
                {T.fixedCosts > 0 && <>Custos fixos {money(T.fixedCosts)} já descontados. </>}
                {T.adjustments > 0 && <>Fora do lucro, como no celular: reembolsos e chargebacks {money(T.adjustments)} ({T.refundCount} reembolso{T.refundCount !== 1 ? 's' : ''}, {T.chargebackCount} chargeback{T.chargebackCount !== 1 ? 's' : ''}). Depois deles: {money(T.cashResult, 2)}.</>}
              </div>
            )}

            {reading.excluded.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--yellow)', background: '#1a1400', padding: '8px 12px', borderRadius: 6 }}>
                ⚠ {reading.excluded.map(s => s.name).join(', ')} fora da soma: sem custos configurados no Opero.
              </div>
            )}

            {/* Store cards */}
            {activeTenant === '__all__' && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 14 }}>
                {[...reading.judged, ...reading.excluded].map(s => (
                  <StoreCard key={s.id} store={s} color={colors[s.id]} />
                ))}
              </div>
            )}
            {activeTenant !== '__all__' && view.stores[0] && (
              <StoreCard store={view.stores[0]} expanded color={colors[activeTenant] ?? STORE_COLORS[0]} />
            )}

            {activeTenant === '__all__'
              ? <AllStoresChart view={view} reading={reading} daily={data.daily} colors={colors} label={PERIOD_LABEL[period]} />
              : <StoreChart view={view} color={colors[activeTenant] ?? STORE_COLORS[0]} label={PERIOD_LABEL[period]} />}

            <div className="muted" style={{ fontSize: 11, textAlign: 'right', marginTop: -8 }}>
              {view.rangeLabel}{activeTenant !== '__all__' && view.stores[0] ? ` no fuso de ${view.stores[0].name}` : ''}
              {age ? ` · pedidos ${agoText(age.orders)} · anúncios ${agoText(age.ads)}` : ''}
              {at ? ` · buscado às ${new Date(at).toLocaleTimeString('pt-BR')}` : ''}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function TabBtn({ children, active, onClick, color }: { children: React.ReactNode; active: boolean; onClick: () => void; color?: string }) {
  return (
    <button
      onClick={onClick}
      style={{
        padding: '4px 10px', borderRadius: 6, fontSize: 12, fontWeight: active ? 600 : 400,
        background: active ? 'var(--surface2)' : 'transparent',
        color: active ? (color ?? 'var(--text)') : 'var(--muted)',
        border: active ? `1px solid ${color ?? 'var(--border)'}` : '1px solid transparent',
        transition: 'all 0.1s', whiteSpace: 'nowrap'
      }}
    >
      {children}
    </button>
  )
}

function StoreCard({ store: s, expanded, color = '#22c55e' }: { store: PortfolioStore; expanded?: boolean; color?: string }) {
  const t = s.totals
  const result = resultOf(t, s.configured)
  return (
    <div className="card" style={{ borderColor: `${color}22` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
        <span style={{ fontWeight: 600, fontSize: 15, color }}>{s.name}</span>
        {s.stale && <span style={{ fontSize: 11, color: 'var(--yellow)' }}>dados atrasados</span>}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: expanded ? 'repeat(6,1fr)' : '1fr 1fr', gap: 12 }}>
        <Metric label={s.configured ? 'Lucro' : 'Receita − anúncios'} value={`${result >= 0 ? '+' : ''}${money(result, 2)}`} color={result >= 0 ? 'var(--green)' : 'var(--red)'} />
        <Metric label="Receita" value={money(t.revenue)} />
        <Metric label="Pedidos" value={String(t.orders)} />
        <Metric label="Anúncios" value={money(t.adSpend)} />
        <Metric label="Margem" value={s.configured && t.margin !== null ? `${t.margin.toFixed(1)}%` : 'N/C'} />
        {expanded && <Metric label="Produto" value={money(t.productCost)} />}
      </div>
      {!s.configured && (
        <div style={{ marginTop: 10, fontSize: 11, color: 'var(--yellow)', background: '#1a1400', padding: '6px 10px', borderRadius: 6 }}>
          ⚠ Configure os custos no Opero AI para ver lucro real
        </div>
      )}
    </div>
  )
}

function Metric({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <div className="muted" style={{ fontSize: 11 }}>{label}</div>
      <div style={{ fontSize: 16, fontWeight: 600, marginTop: 2, color: color ?? 'var(--text)' }}>{value}</div>
    </div>
  )
}
