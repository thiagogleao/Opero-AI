import { useSyncExternalStore } from 'react'
import type { BankPushResult } from '../../../../preload'
import { errText, money } from './format'

/**
 * Atualizar on Finanças reads the banks only this PC can reach before asking
 * the server again: Revolut and Airwallex by API (seconds), and Relay through
 * Claude's connector (a minute or two). The two run side by side; the screen
 * re-reads the server after each one. The status lives here, outside the
 * screen, so it survives switching screens while Relay is still being read.
 */

export type Phase =
  | { state: 'idle' }
  | { state: 'running'; since: number }
  | { state: 'done'; r: BankPushResult }

let pc: Phase = { state: 'idle' }
let relay: Phase = { state: 'idle' }
let snapshot: { pc: Phase; relay: Phase } = { pc, relay }
const listeners = new Set<() => void>()
/** The open Finanças screen's "ask the server again" (null when it is not open). */
let reloadScreen: (() => Promise<void>) | null = null

/** The open screen registers its reload; a Relay read that ends later refreshes whatever screen is open then. */
export function setBankReload(fn: (() => Promise<void>) | null): void { reloadScreen = fn }
const reload = () => (reloadScreen ? reloadScreen().catch(() => undefined) : Promise.resolve())
const emit = () => { snapshot = { pc, relay }; listeners.forEach(l => l()) }

export function useBankRefresh() {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb) } }, () => snapshot)
}

const failed = (err: unknown): BankPushResult => ({ ok: false, code: 1, readings: [], notes: [], error: errText(err), at: new Date().toISOString() })

/**
 * The main process gives up on Relay after 4 minutes (+ the push). A read still
 * "running" well past that never answered (an app whose main process is older
 * than this screen, after a code reload): the screen stops waiting and says to
 * close and reopen the app (a click would only join that same hung run).
 */
export const RELAY_STALE_MS = 8 * 60_000
const relayStale = (p: Phase, now: number) => p.state === 'running' && now - p.since > RELAY_STALE_MS

/**
 * Read the PC's banks and send them; the open screen re-reads the server after
 * each part. Resolves when Revolut/Airwallex are in (Relay keeps going); a
 * click while Relay is still running does not start a second read.
 */
export async function refreshBanks(): Promise<void> {
  // a stale read stays as it is: the main process would only hand this click the same hung run,
  // so the screen keeps saying to reopen the app (that resets this state) instead of counting again
  if (relay.state !== 'running') {
    relay = { state: 'running', since: Date.now() }
    emit()
    void window.api.pushRelay().catch(failed).then(async r => {
      relay = { state: 'done', r }
      emit()
      await reload()
    })
  }
  pc = { state: 'running', since: Date.now() }
  emit()
  const r = await window.api.pushBanks().catch(failed)
  pc = { state: 'done', r }
  emit()
  await reload()
}

const NAMES: Record<string, string> = { 'epoch.revolut': 'Revolut', 'airwallex.main': 'Airwallex' }
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

/** One short line per part. Pure, for the screen. */
export function pcText(p: Phase): { text: string; bad: boolean } | null {
  if (p.state === 'idle') return null
  if (p.state === 'running') return { text: 'Revolut e Airwallex: lendo…', bad: false }
  const { r } = p
  if (!r.ok) return { text: `Revolut e Airwallex não enviados: ${r.error ?? 'erro'}`, bad: true }
  const parts = r.readings.map(x => `${NAMES[x.key] ?? x.key} ${x.error ? `erro (${x.error})` : x.amount === null ? '—' : money(x.amount)}`)
  // the script's notes (pockets left out, movements not read); "no Relay file" is expected here
  const notes = r.notes.filter(n => n !== 'sem arquivo do Relay')
  return { text: `${parts.join(' · ') || 'nada lido'} · enviado às ${hhmm(r.at)}${notes.length ? ` · ${notes.join(' · ')}` : ''}`, bad: r.readings.some(x => !!x.error) }
}

export function relayText(p: Phase, now = Date.now()): { text: string; bad: boolean } | null {
  if (p.state === 'idle') return null
  if (relayStale(p, now)) {
    return { text: 'Relay não respondeu: feche e abra o app, depois clique em Atualizar de novo', bad: true }
  }
  if (p.state === 'running') {
    const s = Math.max(0, Math.round((now - p.since) / 1000))
    return { text: `Relay: lendo pelo conector do Claude… ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}min ${s % 60}s`}`, bad: false }
  }
  const { r } = p
  if (!r.ok) return { text: `Relay não lido: ${r.error ?? 'erro'}`, bad: true }
  const accounts = r.readings.filter(x => x.key.startsWith('relay.'))
  const bad = accounts.filter(x => x.error)
  // an account the connector did not return, or the run saying a step failed, comes in the notes
  const notes = r.notes.filter(n => n !== 'sem arquivo do Relay')
  return {
    text: `Relay: ${accounts.length - bad.length} de ${accounts.length} contas lidas às ${hhmm(r.at)}${bad.length ? ` (sem leitura: ${bad.map(x => x.key.slice(6)).join(', ')})` : ''}${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
    bad: bad.length > 0 || accounts.length === 0 || notes.length > 0,
  }
}
