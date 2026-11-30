'use client'

/**
 * RefreshButton — "Atualizar" in the top bar, next to Freshness: starts a
 * Shopify and a Meta collection for the stores on screen (POST /api/refresh,
 * the same rules as the phone: a lane that ran under 2 minutes ago is not run
 * again, an archived store never syncs, a partner only refreshes their own
 * stores), follows the real runs (GET /api/sync-status) and, when they are
 * done, re-reads the page (router.refresh) so every number and the freshness
 * badge come from the new data. The outcome stays as one short line until the
 * next click or a dismissal.
 *
 * Props: { storeIds: string[] } — the active (not archived) stores in view;
 * the button is not rendered without one.
 */

import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/ui/Icon'
import { callApi } from '@/components/settings/messages'
import type { RefreshResponse } from '@/lib/sync/refresh'
import type { StoreFreshness } from '@/lib/sync/status'
import { GIVE_UP_MS, POLL_MS, lanesFinished, lanesToWatch, outcomeText } from './refreshRun'
import s from './shell.module.css'

type Run =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'done'; tone: 'ok' | 'warn'; text: string }

export function RefreshButton({ storeIds }: { storeIds: string[] }) {
  const router = useRouter()
  const [run, setRun] = useState<Run>({ phase: 'idle' })
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // A clean result fades after a few seconds; a warning stays until closed.
  useEffect(() => {
    if (run.phase !== 'done' || run.tone !== 'ok') return
    const t = setTimeout(() => setRun({ phase: 'idle' }), 6_000)
    return () => clearTimeout(t)
  }, [run])

  if (!storeIds.length) return null
  const busy = run.phase === 'running'

  async function start() {
    if (busy) return
    setRun({ phase: 'running' })
    const started = Date.now() // clock-ok: how long the button has waited, not a period
    const res = await callApi<RefreshResponse>('/api/refresh', { method: 'POST', body: JSON.stringify({ storeIds }) })
    if (!alive.current) return
    if (!res.ok || !res.data) {
      setRun({ phase: 'done', tone: 'warn', text: res.status === 503 ? 'Sincronização desligada neste servidor.' : res.error ?? 'Não foi possível atualizar.' })
      return
    }
    const jobs = res.data.jobs
    const lanes = lanesToWatch(jobs)
    if (!lanes.length) {
      setRun({ phase: 'done', ...outcomeText(jobs, null) })
      router.refresh()
      return
    }
    const ids = [...new Set(lanes.map(l => l.storeId))].join(',')
    let last: StoreFreshness[] | null = null
    for (;;) {
      await new Promise(r => setTimeout(r, POLL_MS))
      if (!alive.current) return
      const st = await callApi<{ stores: StoreFreshness[] }>(`/api/sync-status?storeIds=${encodeURIComponent(ids)}`)
      if (!alive.current) return
      if (st.ok && st.data) {
        last = st.data.stores
        if (lanesFinished(lanes, last)) {
          setRun({ phase: 'done', ...outcomeText(jobs, last) })
          router.refresh()
          return
        }
      }
      if (Date.now() - started > GIVE_UP_MS) { // clock-ok: how long the button has waited
        setRun({ phase: 'done', ...outcomeText(jobs, last, true) })
        router.refresh()
        return
      }
    }
  }

  return (
    <span className={s.refresh}>
      <button
        type="button"
        className={s.refreshBtn}
        onClick={start}
        disabled={busy}
        aria-busy={busy || undefined}
        aria-label={busy ? 'Atualizando os números' : 'Atualizar os números agora'}
        title="Busca pedidos e anúncios agora, sem esperar a próxima sincronização"
      >
        {busy ? <span className={s.spin} aria-hidden="true" /> : <Icon name="refresh" size={14} />}
        {busy ? 'Atualizando…' : 'Atualizar'}
      </button>
      {run.phase === 'done' && (
        <span className={run.tone === 'ok' ? s.refreshOk : s.refreshWarn} role="status">
          {run.text}
          <button type="button" className={s.refreshClose} onClick={() => setRun({ phase: 'idle' })} aria-label="Fechar aviso">
            <Icon name="x" size={12} />
          </button>
        </span>
      )}
    </span>
  )
}
