import { useCallback, useEffect, useRef, useState } from 'react'
import type { FinanceActionAnswer, FinanceState } from '../../../preload'
import Overview from '../components/finance/Overview'
import Expenses from '../components/finance/Expenses'
import Bridge from '../components/finance/Bridge'
import { ago, errText } from '../components/finance/format'
import { Banner, Button } from '../components/finance/ui'
import { pcText, refreshBanks, relayText, setBankReload, useBankRefresh } from '../components/finance/BankRefresh'

/**
 * Finanças: how much money is in the owner's name right now, box by box,
 * how it moved, where the month's money went, and why Opero's profit is
 * higher than the real growth.
 *
 * Everything comes from /api/mobile/finance (frontend/lib/finance/core.ts):
 * one GET for the state when the screen opens; the month's spending and the
 * profit bridge are asked for only when their tab is opened. The old copy on
 * this PC (state.json, with balances written into the code) is gone: a screen
 * that cannot reach the server says so instead of showing other numbers.
 *
 * Atualizar first reads the banks only this PC can reach (Revolut, Airwallex,
 * and Relay through Claude's connector) and sends them, then asks again (see
 * BankRefresh.tsx).
 */

type Tab = 'visao' | 'gastos' | 'lucro'
const TABS: { id: Tab; label: string }[] = [
  { id: 'visao', label: 'Visão' },
  { id: 'gastos', label: 'Gastos' },
  { id: 'lucro', label: 'Lucro' },
]

/** Kept while the app runs: coming back to the screen shows the last state at once. */
let lastState: { s: FinanceState; at: number } | null = null
let lastTab: Tab = 'visao'

/**
 * Only the newest answer is shown: a bank refresh can overlap a focus reload,
 * and a reload that started before a save must not undo it. A save bumps the
 * sequence too. `loadsInFlight` keeps the spinner on while any read runs.
 */
let loadSeq = 0
let loadsInFlight = 0

/** Focus asks again, but not more than this often. */
const REFOCUS_MS = 30 * 1000

export default function PersonalFinance() {
  const [s, setS] = useState<FinanceState | null>(lastState?.s ?? null)
  const [at, setAt] = useState<number | null>(lastState?.at ?? null)
  const [tab, setTabState] = useState<Tab>(lastTab)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [, tick] = useState(0)
  const atRef = useRef(at)
  atRef.current = at
  const banks = useBankRefresh()
  const pcLine = pcText(banks.pc)
  const relayLine = relayText(banks.relay)
  const relayRunning = banks.relay.state === 'running'
  const pcRunning = banks.pc.state === 'running'

  const setTab = (t: Tab) => { lastTab = t; setTabState(t) }

  const apply = (next: FinanceState) => {
    const now = Date.now()
    lastState = { s: next, at: now }
    setS(next); setAt(now)
  }

  const load = useCallback(async (fresh = false) => {
    const seq = ++loadSeq
    loadsInFlight++
    setLoading(true)
    try {
      const next = await window.api.getFinance(fresh)
      if (seq !== loadSeq) return
      apply(next)
      setError(null)
    } catch (err) {
      // the last numbers stay on screen, marked as not refreshed
      if (seq === loadSeq) setError(errText(err))
    } finally {
      loadsInFlight--
      if (loadsInFlight === 0) setLoading(false)
    }
  }, [])

  // the Relay read's clock ticks while it runs
  useEffect(() => {
    if (!relayRunning) return
    const t = setInterval(() => tick(n => n + 1), 1000)
    return () => clearInterval(t)
  }, [relayRunning])

  useEffect(() => {
    setBankReload(() => load(true))
    return () => setBankReload(null)
  }, [load])

  const refresh = useCallback(() => refreshBanks(), [])

  useEffect(() => {
    load()
    const onFocus = () => {
      if (document.visibilityState !== 'visible') return
      if (atRef.current && Date.now() - atRef.current < REFOCUS_MS) return
      load()
    }
    window.addEventListener('focus', onFocus)
    // the "há X min" under the title keeps counting
    const t = setInterval(() => tick(n => n + 1), 60_000)
    return () => { window.removeEventListener('focus', onFocus); clearInterval(t) }
  }, [load])

  const act = useCallback(async (body: Record<string, unknown>): Promise<FinanceActionAnswer | null> => {
    setBusy(true)
    try {
      const answer = await window.api.financeAction(body)
      const { result: _result, ...state } = answer
      if (Array.isArray(state.operations)) {
        loadSeq++ // a read already on its way has the state before this save
        apply(state as FinanceState)
      }
      setError(null)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
      return answer
    } catch (err) {
      setError(`Não salvou: ${errText(err)}`)
      return null
    } finally {
      setBusy(false)
    }
  }, [])

  if (!s) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', flexDirection: 'column', gap: 12 }}>
        {error ? (
          <>
            <span style={{ color: '#ef4444', fontSize: 14 }}>Não consegui buscar as Finanças</span>
            <span style={{ color: '#555', fontSize: 12, whiteSpace: 'pre-wrap', textAlign: 'center', maxWidth: 520 }}>{error}</span>
            <Button onClick={() => load()} style={{ marginTop: 8 }}>Tentar novamente</Button>
          </>
        ) : (
          <>
            <div className="spin" style={{ width: 36, height: 36 }} />
            <span style={{ color: '#555', fontSize: 13 }}>Carregando Finanças…</span>
          </>
        )}
      </div>
    )
  }

  return (
    <div style={{ padding: '20px 24px 40px', overflowY: 'auto', height: '100%', boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, color: '#fff', letterSpacing: -0.5 }}>Finanças</div>
          <div style={{ fontSize: 12, color: '#555', marginTop: 2 }}>
            Buscado {ago(at ? new Date(at).toISOString() : null)} · o dia fecha sozinho às 23:50 (Brasília)
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {busy && <span style={{ color: '#888', fontSize: 12 }}>Salvando…</span>}
          {saved && !busy && <span style={{ color: '#22c55e', fontSize: 12 }}>✓ Salvo</span>}
          <div style={{ display: 'flex', gap: 3, background: '#0e0e16', border: '1px solid #1e1e2a', borderRadius: 9, padding: 3 }}>
            {TABS.map(t => (
              <button key={t.id} onClick={() => setTab(t.id)} style={{
                padding: '5px 14px', borderRadius: 6, fontSize: 12, fontWeight: 600,
                background: tab === t.id ? '#22c55e' : 'transparent', color: tab === t.id ? '#000' : '#555',
                border: 'none', cursor: 'pointer',
              }}>{t.label}</button>
            ))}
          </div>
          <button onClick={refresh} disabled={loading || pcRunning} title="Lê Revolut, Airwallex e Relay neste PC, envia ao servidor e busca de novo, lendo o Meta na hora" style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '5px 11px', borderRadius: 8, fontSize: 12, fontWeight: 600,
            border: `1px solid ${error ? '#ef4444' : '#1e1e2a'}`, background: '#0e0e16', color: error ? '#ef4444' : '#555',
            cursor: loading || pcRunning ? 'default' : 'pointer', opacity: loading || pcRunning ? 0.6 : 1,
          }}>
            <span style={{ fontSize: 13, lineHeight: 1, animation: loading || pcRunning ? 'spin 0.7s linear infinite' : undefined }}>⟳</span>
            {pcRunning ? 'Lendo os bancos...' : loading ? 'Atualizando...' : 'Atualizar'}
          </button>
        </div>
      </div>

      {(pcLine || relayLine) && (
        <div style={{ marginTop: -10, marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11 }}>
          {pcLine && <span style={{ color: pcLine.bad ? '#eab308' : '#666' }}>{pcLine.text}</span>}
          {relayLine && <span style={{ color: relayLine.bad ? '#eab308' : '#666' }}>{relayLine.text}</span>}
        </div>
      )}

      {error && <Banner color="#ef4444">{error.startsWith('Não salvou') ? error : `Não atualizou: ${error}. Números de ${ago(at ? new Date(at).toISOString() : null)}.`}</Banner>}

      {s.operations.length === 0 ? (
        <Banner color="#eab308">
          O servidor respondeu, mas ainda não tem nenhuma caixa cadastrada (EPOCH, Relay, MOKOO, Airwallex…). As caixas são gravadas pelo seed das Finanças.
        </Banner>
      ) : (
        <>
          {tab === 'visao' && <Overview s={s} act={act} busy={busy} onOpenBridge={() => setTab('lucro')} />}
          {tab === 'gastos' && <Expenses today={s.today} act={act} busy={busy} />}
          {tab === 'lucro' && <Bridge today={s.today} />}
        </>
      )}
    </div>
  )
}
