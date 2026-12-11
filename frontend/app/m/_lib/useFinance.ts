'use client'

/**
 * Fetching for the phone's Finanças: GET /api/mobile/finance (the state),
 * GET ?view=expenses (the month's spending) and POST {action} (a change).
 *
 * Same rules as useMobileData, on a smaller screen:
 *  - every GET has an AbortController; a newer request aborts the older one,
 *    and a change's answer aborts a GET still running, so a slow GET that
 *    left before the change never paints the old numbers over the new ones;
 *  - same origin with the owner's cookie (credentials: 'same-origin'); a POST
 *    is JSON, which the route requires (a form post from another origin could
 *    otherwise ride the cookie);
 *  - no polling: these are balances read every few hours, not live sales. The
 *    state is read on open, when the app comes back after a while, and on
 *    "Atualizar" (which also reads Meta again, ?fresh=1).
 *
 * The response shapes of the expense report and the supplier preview are
 * mirrored here from the contract (lib/finance/transactions.ts and
 * supplier.ts own them); a client file never imports the server modules.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { FinanceState } from '@/lib/finance/core'

const URL_ = '/api/mobile/finance'
/** Back to the app after this long: read again. */
const STALE_ON_RETURN_MS = 5 * 60_000

export interface ParsedInvoice {
  label: string
  tenantId: string | null
  store: string | null
  invoiceAt: string
  newOrders: number | null
  previousDue: number | null
  totalDue: number
  raw: string
  /** The reader doubts this statement (credit kept as 0, only new orders, sums that disagree). */
  warning?: string
  /** No WhatsApp date prefix: invoiceAt is the paste time, a guess the owner corrects. */
  undated?: boolean
}
export interface ParsedSupplier { invoices: ParsedInvoice[]; unmatched: string[] }

export interface ExpenseGroup {
  kind: string
  category: string
  /** 'Pessoal' for the owner's own spending, 'Empresa' otherwise. */
  group: 'Pessoal' | 'Empresa'
  total: number
  count: number
  items: { counterparty: string; total: number; count: number }[]
}
export interface ExpensesReport {
  month: string
  mine: boolean
  total: number
  groups: ExpenseGroup[]
  uncategorized: { id: number; occurredAt: string; amountUsd: number; counterparty: string; description: string; source: string; operation: string | null }[]
  income: { category: string; total: number }[]
  thirdPartyAds: { spent: number; received: number; net: number }
  withdrawals: { total: number; items: { occurredAt: string; amountUsd: number; counterparty: string; operation: string | null; to: 'owner' | 'partner' | null }[] }
  reimbursements: { total: number; count: number }
}

export type FinanceErrorKind = 'session' | 'bad' | 'server' | 'network'

export class FinanceRequestError extends Error {
  constructor(public kind: FinanceErrorKind, message: string) { super(message) }
}

/** The auth guard answers a plain-text 404; the route's own errors are JSON
 *  `{error}` with words meant for the screen (never a raw upstream body). */
async function errorOf(res: Response): Promise<FinanceRequestError> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null
  const msg = typeof body?.error === 'string' ? body.error : null
  if (res.status === 404 && !msg) return new FinanceRequestError('session', 'Sessão expirada neste aparelho')
  if (res.status === 400 || res.status === 415) return new FinanceRequestError('bad', msg ?? 'Pedido inválido')
  return new FinanceRequestError('server', msg ?? `Erro ${res.status}`)
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError'

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init })
  } catch (err) {
    if (isAbort(err)) throw err
    throw new FinanceRequestError('network', 'Sem conexão com o servidor')
  }
  if (!res.ok) throw await errorOf(res)
  return await res.json() as T
}

function post<T>(body: Record<string, unknown>): Promise<T> {
  return call<T>(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

export const errorMessage = (err: unknown) => (err instanceof FinanceRequestError ? err.message : 'Não foi possível concluir')

// ─── State ────────────────────────────────────────────────────────────────────

export interface FinanceLoad {
  data: FinanceState | null
  /** When the data arrived (ms epoch, device clock). */
  fetchedAt: number | null
  error: FinanceRequestError | null
  loading: boolean
  /** fresh: Meta read again on the server (the "Atualizar" button). */
  load: (fresh?: boolean) => void
  /** One change (setValue, addSupplierInvoices, …): the new state is adopted
   *  and the action's `result` returned. Throws FinanceRequestError. */
  act: (body: Record<string, unknown>) => Promise<unknown>
  /** Reads a pasted supplier message; saves nothing. */
  parseSupplier: (text: string) => Promise<ParsedSupplier>
}

export function useFinance(): FinanceLoad {
  const [state, setState] = useState<{ data: FinanceState | null; fetchedAt: number | null; error: FinanceRequestError | null }>({ data: null, fetchedAt: null, error: null })
  const [loading, setLoading] = useState(false)
  const inflight = useRef<AbortController | null>(null)
  const fetchedAt = useRef<number | null>(null)

  const load = useCallback((fresh = false) => {
    inflight.current?.abort()
    const ctrl = new AbortController()
    inflight.current = ctrl
    setLoading(true)
    call<FinanceState>(`${URL_}${fresh ? '?fresh=1' : ''}`, { signal: ctrl.signal })
      .then(data => {
        if (ctrl.signal.aborted) return
        const at = Date.now() // clock-ok: when the answer arrived (device time is enough)
        fetchedAt.current = at
        setState({ data, fetchedAt: at, error: null })
      })
      .catch(err => {
        if (isAbort(err) || ctrl.signal.aborted) return
        setState(prev => ({ ...prev, error: err instanceof FinanceRequestError ? err : new FinanceRequestError('server', 'Finanças indisponível') }))
      })
      .finally(() => {
        if (inflight.current === ctrl) { inflight.current = null; setLoading(false) }
      })
  }, [])

  useEffect(() => {
    // After the mount effects, as MobileApp opens the app (no setState in the effect body).
    const first = setTimeout(() => load(), 0)
    const onVis = () => {
      if (document.visibilityState !== 'visible') return
      if (!fetchedAt.current || Date.now() - fetchedAt.current > STALE_ON_RETURN_MS) load() // clock-ok: age of the answer, not a period
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearTimeout(first)
      document.removeEventListener('visibilitychange', onVis)
      inflight.current?.abort()
    }
  }, [load])

  const act = useCallback(async (body: Record<string, unknown>) => {
    const answer = await post<FinanceState & { result: unknown }>(body)
    // The change's answer is newer than any GET still running.
    if (inflight.current) { inflight.current.abort(); inflight.current = null; setLoading(false) }
    const { result, ...data } = answer
    const at = Date.now() // clock-ok: when the answer arrived
    fetchedAt.current = at
    setState({ data, fetchedAt: at, error: null })
    return result
  }, [])

  const parseSupplier = useCallback(async (text: string) => {
    const answer = await post<{ result: ParsedSupplier }>({ action: 'parseSupplier', text })
    return { invoices: answer.result?.invoices ?? [], unmatched: answer.result?.unmatched ?? [] }
  }, [])

  return { ...state, loading, load, act, parseSupplier }
}

// ─── Expenses ─────────────────────────────────────────────────────────────────

export function useExpenses(month: string | null, mine: boolean) {
  const key = month ? `${month}|${mine ? 1 : 0}` : null
  const [state, setState] = useState<{ key: string | null; data: ExpensesReport | null; error: FinanceRequestError | null }>({ key: null, data: null, error: null })
  const [tick, setTick] = useState(0)
  // The request that last finished (month, mode and reload count): loading is
  // anything asked after it, derived instead of set inside the effect.
  const [doneKey, setDoneKey] = useState<string | null>(null)
  const askKey = key ? `${key}|${tick}` : null

  useEffect(() => {
    if (!key || !month) return
    const ctrl = new AbortController()
    const q = new URLSearchParams({ view: 'expenses', month })
    if (mine) q.set('mine', '1')
    call<ExpensesReport>(`${URL_}?${q}`, { signal: ctrl.signal })
      .then(data => { if (!ctrl.signal.aborted) setState({ key, data, error: null }) })
      .catch(err => {
        if (isAbort(err) || ctrl.signal.aborted) return
        // another month's report never stays under this month's error
        setState(prev => ({ key, data: prev.key === key ? prev.data : null, error:err instanceof FinanceRequestError ? err : new FinanceRequestError('server', 'Gastos indisponíveis') }))
      })
      .finally(() => { if (!ctrl.signal.aborted) setDoneKey(`${key}|${tick}`) })
    return () => ctrl.abort()
  }, [key, month, mine, tick])

  return {
    /** Only the answer for the month and mode asked; another one's stays out. */
    data: state.key === key ? state.data : null,
    error: state.key === key ? state.error : null,
    loading: askKey !== null && askKey !== doneKey,
    reload: () => setTick(t => t + 1),
  }
}
