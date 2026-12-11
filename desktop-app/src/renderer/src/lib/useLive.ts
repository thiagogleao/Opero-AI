import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Data that stays current while the window is open, the way the phone does.
 *
 * The old screens loaded once and then kept their copy for five minutes on
 * top of the main process's minute, with nothing asking again: the window sat
 * in the tray all day showing the morning's numbers. Here the last answer is
 * shown at once (it survives a tab switch), and a new one is asked for when
 * the screen opens, when the window comes back to the front, and every minute
 * while it is visible. Atualizar asks the main process to drop its copy too.
 */

const STALE_MS = 30 * 1000
const POLL_MS = 60 * 1000

const _store = new Map<string, { at: number; value: unknown }>()

/** Forget every screen's copy (Atualizar on one screen is Atualizar on all). */
export function clearLive() { _store.clear() }

export function useLive<T>(key: string, load: () => Promise<T>) {
  const hit = _store.get(key) as { at: number; value: T } | undefined
  const [data, setData] = useState<T | null>(hit?.value ?? null)
  const [at, setAt] = useState<number | null>(hit?.at ?? null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const loadRef = useRef(load)
  loadRef.current = load
  const keyRef = useRef(key)
  keyRef.current = key
  /** Every request gets a number; only the newest one speaks to the screen. */
  const seq = useRef(0)
  /** The key of the newest request still running, if any. */
  const running = useRef<string | null>(null)
  const alive = useRef(true)
  // Set again on every mount: StrictMode mounts, unmounts and mounts again,
  // and a ref left false would drop every answer after that.
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const fetchNow = useCallback(async (force = false) => {
    const k = keyRef.current
    const cur = _store.get(k)
    if (!force) {
      if (cur && Date.now() - cur.at < STALE_MS) return
      // The same question is already on its way: wait for it.
      if (running.current === k) return
    }
    const my = ++seq.current
    running.current = k
    setBusy(true)
    try {
      if (force) { clearLive(); await window.api.refreshCache().catch(() => null) }
      const value = await loadRef.current()
      if (my !== seq.current) return  // a newer request took over
      const now = Date.now()
      _store.set(k, { at: now, value })
      if (alive.current && keyRef.current === k) { setData(value); setAt(now); setError(null) }
    } catch (e) {
      if (my === seq.current && alive.current && keyRef.current === k) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (my === seq.current) {
        running.current = null
        if (alive.current) setBusy(false)
      }
    }
  }, [])

  // A new key (another period or store): show its copy if there is one, then ask.
  useEffect(() => {
    const c = _store.get(key) as { at: number; value: T } | undefined
    setData(c?.value ?? null)
    setAt(c?.at ?? null)
    setError(null)
    fetchNow()
  }, [key, fetchNow])

  useEffect(() => {
    const onFocus = () => fetchNow()
    const onVisible = () => { if (document.visibilityState === 'visible') fetchNow() }
    const t = setInterval(() => { if (document.visibilityState === 'visible') fetchNow() }, POLL_MS)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(t)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [fetchNow])

  return { data, at, error, busy, refresh: () => fetchNow(true) }
}
