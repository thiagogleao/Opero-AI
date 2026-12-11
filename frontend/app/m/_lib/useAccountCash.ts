'use client'

/**
 * Fetching for the "Resultado da conta" card: GET /api/mobile/charges.
 *
 * Same rules as useDetail (useMobileData.ts), kept out of the 45 s poll:
 *  - fetched when the selection (store/period) changes, when an Atualizar
 *    finishes (forceSignal), and when the home's window moves (the day turned
 *    and "Hoje" is a new date);
 *  - and, like a detail tab, on a home poll once the card is older than
 *    DETAIL_STALE_MS: its lucro and refunds are the engine's, so they must not
 *    stay frozen under a band that the poll keeps current;
 *  - one AbortController per request; a new one aborts the old;
 *  - an answer is kept only while its selection is still the one on screen
 *    and its echoed request matches it.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Selection } from '@/lib/period'
import { DETAIL_STALE_MS, type LoadError } from './useMobileData'
import { apiQuery, echoMatches, selectionKey } from './request'
import type { MobileChargesResponse } from './charges'

interface State {
  data: MobileChargesResponse | null
  /** selectionKey() the data answers. */
  dataKey: string | null
  error: LoadError | null
  errorKey: string | null
  loadingKey: string | null
}

async function errorOf(res: Response): Promise<LoadError> {
  const at = Date.now() // clock-ok: when the error arrived (not a period)
  const body = await res.json().catch(() => null) as { error?: unknown } | null
  const msg = typeof body?.error === 'string' ? body.error : null
  // The auth guard answers a plain-text 404; a JSON 404 is an unknown store.
  if (res.status === 404 && !msg) return { kind: 'session', message: 'Sessão expirada neste aparelho', at }
  if (res.status === 404) return { kind: 'store', message: msg ?? 'Loja não encontrada', at }
  if (res.status === 400) return { kind: 'bad', message: msg ?? 'Pedido inválido', at }
  return { kind: 'server', message: msg ?? `Erro ${res.status}`, at }
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError'

export function useAccountCash(
  sel: Selection | null,
  /** Bumped when an "Atualizar" finishes: read again. */
  forceSignal: number,
  /** "from|to" of the home answer on screen, only when it answers this selection. */
  homeRange: string | null = null,
  /** Bumped on every home answer: refetch only when the card is stale. */
  pollSignal = 0,
) {
  const [state, setState] = useState<State>({ data: null, dataKey: null, error: null, errorKey: null, loadingKey: null })
  const [retry, setRetry] = useState(0)
  const wantRef = useRef<string | null>(null)
  const ctrlRef = useRef<AbortController | null>(null)
  const inflightKey = useRef<string | null>(null)
  const fetchedRef = useRef<{ key: string; range: string; at: number } | null>(null)
  const lastForce = useRef({ force: forceSignal, retry })

  const key = sel ? selectionKey(sel) : null

  useEffect(() => { wantRef.current = key }, [key])

  useEffect(() => {
    const forced = lastForce.current.force !== forceSignal || lastForce.current.retry !== retry
    lastForce.current = { force: forceSignal, retry }
    if (!key || !sel) {
      ctrlRef.current?.abort()
      return
    }
    if (!forced) {
      // Already on its way, or already answered for this selection and window.
      if (inflightKey.current === key) return
      const prev = fetchedRef.current
      if (prev && prev.key === key && (!homeRange || prev.range === homeRange) && Date.now() - prev.at < DETAIL_STALE_MS) return // clock-ok: staleness
    }
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    inflightKey.current = key
    const wanted = () => !ctrl.signal.aborted && wantRef.current === key
    const settle = (patch: Partial<State>) => {
      if (ctrlRef.current === ctrl) { ctrlRef.current = null; inflightKey.current = null }
      setState(p => ({ ...p, ...patch, loadingKey: p.loadingKey === key ? null : p.loadingKey }))
    }
    setState(p => ({ ...p, loadingKey: key }))
    fetch(`/api/mobile/charges?${apiQuery(sel)}`, { signal: ctrl.signal, cache: 'no-store', credentials: 'same-origin' })
      .then(async res => {
        if (!res.ok) {
          const error = await errorOf(res)
          settle(wanted() ? { error, errorKey: key } : {})
          return
        }
        const body = await res.json() as MobileChargesResponse
        if (!wanted() || !echoMatches(body.request, sel)) { settle({}); return }
        fetchedRef.current = { key, range: `${body.range.from}|${body.range.to}`, at: Date.now() /* clock-ok: staleness */ }
        settle({ data: body, dataKey: key, error: null, errorKey: null })
      })
      .catch(err => {
        if (isAbort(err)) { if (ctrlRef.current === ctrl) settle({}); return }
        settle(wanted() ? { error: { kind: 'network', message: 'Sem conexão com o servidor', at: Date.now() /* clock-ok: error timestamp, not a period */ }, errorKey: key } : {})
      })
    // `sel` is represented by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, forceSignal, retry, homeRange, pollSignal])

  // On unmount, cancel and forget the request: under React's dev double mount
  // the effect above runs again right after this, and a stale inflightKey would
  // make it skip the fetch, leaving the card empty.
  useEffect(() => () => {
    ctrlRef.current?.abort()
    ctrlRef.current = null
    inflightKey.current = null
  }, [])

  const reload = useCallback(() => setRetry(r => r + 1), [])
  return { ...state, key, reload }
}
