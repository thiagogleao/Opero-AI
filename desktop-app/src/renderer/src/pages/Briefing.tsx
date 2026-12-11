import { useEffect } from 'react'
import type { Alert, Portfolio, PortfolioStore } from '../../../preload'
import { localIso, readPortfolio, resultOf } from '../lib/portfolio'
import { useLive } from '../lib/useLive'

type Props = { onOpenDashboard: () => void }

function fmt(n: number, decimals = 0) {
  return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

function greeting() {
  const h = new Date().getHours()
  if (h < 12) return 'Bom dia'
  if (h < 18) return 'Boa tarde'
  return 'Boa noite'
}

function ptDate(d: Date) {
  return d.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}


interface BriefingData { yesterday: Portfolio; month: Portfolio; alerts: Alert[] }

async function loadBriefing(): Promise<BriefingData> {
  // The phone's "Ontem" and "30 dias": its calendar, its stores in the sum.
  const [yesterday, month, alerts] = await Promise.all([
    window.api.getPortfolio({ period: 'yesterday' }),
    window.api.getPortfolio({ period: '30d' }),
    window.api.getAlerts().catch(() => [] as Alert[]),
  ])
  return { yesterday, month, alerts }
}

export default function Briefing({ onOpenDashboard }: Props) {
  // useLive asks again when the window comes back to the front: the window
  // now keeps its page between tray visits, so a mount-only load would show
  // last night's "Ontem" the next morning.
  const { data, error, at } = useLive('briefing', loadBriefing)
  const loading = !data && !error
  const yesterday = data?.yesterday ?? null
  const month = data?.month ?? null
  const alerts = data?.alerts ?? []

  // Mark briefing as seen today — on this machine's calendar: in UTC, after
  // 21:00 it was already "tomorrow" and the next morning was skipped.
  useEffect(() => {
    if (data) window.api.setState({ briefingDate: localIso() }).catch(() => null)
  }, [data])

  const yr = yesterday ? readPortfolio(yesterday) : null
  const mr = month ? readPortfolio(month) : null
  const totalYesterdayProfit = yr ? resultOf(yr.totals, yr.withCosts) : 0
  const totalMonthProfit = mr ? resultOf(mr.totals, mr.withCosts) : 0
  const storeResult = (s: PortfolioStore) => resultOf(s.totals, s.configured)
  const yStores = yr ? [...yr.judged, ...yr.excluded] : []
  const excludedNote = yr && yr.excluded.length ? ` · sem ${yr.excluded.map(s => s.name).join(', ')} (sem custos)` : ''

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      minHeight: '100vh', padding: '40px 32px', gap: 32, maxWidth: 860, margin: '0 auto'
    }}>
      {/* Header */}
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 36, fontWeight: 700, letterSpacing: -1 }}>
          {greeting()}, Thiago 👋
        </div>
        <div style={{ color: 'var(--muted)', marginTop: 6, textTransform: 'capitalize' }}>
          {ptDate(new Date())}
        </div>
      </div>

      {error && (
        <div className="card" style={{ background: '#2a1010', borderColor: 'var(--red)', color: 'var(--red)', textAlign: 'center' }}>
          ⚠ {data ? 'Não atualizou' : 'Não consegui buscar os números'}: {error}{data && at ? ` Números de ${new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.` : ''}
        </div>
      )}

      {loading && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
          <div className="spin" style={{ width: 32, height: 32 }} />
          <span className="muted">Carregando dados das lojas...</span>
        </div>
      )}

      {data && (
        <>
          {/* Alerts */}
          {alerts.length > 0 && (
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {alerts.map((a, i) => (
                <div key={i} className="card" style={{
                  padding: '12px 16px',
                  background: a.level === 'error' ? '#2a1010' : '#1a1a0a',
                  borderColor: a.level === 'error' ? 'var(--red)' : 'var(--yellow)',
                  color: a.level === 'error' ? 'var(--red)' : 'var(--yellow)',
                  display: 'flex', gap: 10, alignItems: 'center', fontSize: 13
                }}>
                  {a.level === 'error' ? '🔴' : '🟡'} <strong>{a.store}:</strong> {a.message}
                </div>
              ))}
            </div>
          )}

          {/* Summary row */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, width: '100%' }}>
            <div className="card" style={{ textAlign: 'center' }}>
              <div className="muted" style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: 1 }}>Lucro Ontem</div>
              <div style={{ fontSize: 32, fontWeight: 700, marginTop: 8 }}
                className={totalYesterdayProfit >= 0 ? 'pos' : 'neg'}>
                {totalYesterdayProfit >= 0 ? '+' : '-'}${fmt(Math.abs(totalYesterdayProfit), 2)}
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {yr?.totals.orders ?? 0} pedidos • {yesterday?.rangeLabel}{excludedNote}
              </div>
            </div>
            <div className="card" style={{ textAlign: 'center' }}>
              <div className="muted" style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: 1 }}>Lucro Últimos 30 dias</div>
              <div style={{ fontSize: 32, fontWeight: 700, marginTop: 8 }}
                className={totalMonthProfit >= 0 ? 'pos' : 'neg'}>
                {totalMonthProfit >= 0 ? '+' : '-'}${fmt(Math.abs(totalMonthProfit), 2)}
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {mr?.totals.orders ?? 0} pedidos • {month?.rangeLabel}
              </div>
            </div>
          </div>

          {/* Per-store cards */}
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.max(1, Math.min(yStores.length, 3))}, 1fr)`, gap: 14, width: '100%' }}>
            {yStores.map(store => {
              const mo = month?.stores.find(m => m.id === store.id)
              const profit = storeResult(store)
              const moProfit = mo ? storeResult(mo) : null
              return (
                <div key={store.id} className="card" style={{ position: 'relative', opacity: store.configured ? 1 : 0.7 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <span style={{ fontWeight: 600, fontSize: 15 }}>{store.name}</span>
                    <span style={{
                      fontSize: 11, padding: '2px 8px', borderRadius: 20,
                      background: store.totals.orders > 0 ? '#0d2a1a' : '#1a0d0d',
                      color: store.totals.orders > 0 ? 'var(--green)' : 'var(--muted)'
                    }}>
                      {store.totals.orders > 0 ? `${store.totals.orders} pedidos` : 'Sem pedidos'}
                    </span>
                  </div>
                  <div style={{ marginBottom: 4 }}>
                    <span className="muted" style={{ fontSize: 11 }}>{store.configured ? 'Lucro ontem' : 'Receita − anúncios ontem (sem custos)'}</span>
                    <div style={{ fontSize: 22, fontWeight: 700 }}
                      className={profit >= 0 ? 'pos' : 'neg'}>
                      {profit >= 0 ? '+' : '-'}${fmt(Math.abs(profit), 2)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 16, marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <div className="muted" style={{ fontSize: 11 }}>Receita</div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>${fmt(store.totals.revenue, 0)}</div>
                    </div>
                    <div>
                      <div className="muted" style={{ fontSize: 11 }}>30 dias</div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}
                        className={moProfit !== null && moProfit >= 0 ? 'pos' : 'neg'}>
                        {moProfit !== null ? `${moProfit >= 0 ? '+' : '-'}$${fmt(Math.abs(moProfit), 0)}` : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="muted" style={{ fontSize: 11 }}>Margem</div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>
                        {store.configured && store.totals.margin !== null ? `${store.totals.margin.toFixed(1)}%` : 'N/A'}
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Action button */}
          <button
            onClick={onOpenDashboard}
            style={{
              padding: '14px 40px', borderRadius: 10,
              background: 'var(--green)', color: '#000',
              fontWeight: 700, fontSize: 15,
              transition: 'opacity 0.15s'
            }}
            onMouseEnter={e => (e.currentTarget.style.opacity = '0.85')}
            onMouseLeave={e => (e.currentTarget.style.opacity = '1')}
          >
            Ver Dashboard Completo →
          </button>
        </>
      )}
    </div>
  )
}
