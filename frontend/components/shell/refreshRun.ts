/**
 * The top bar's "Atualizar": what POST /api/refresh started and, from
 * GET /api/sync-status, when those collectors are done and how they ended.
 * Pure, so the button's states are tested without a server (__tests__).
 *
 * Done means every lane it started, joined or found running is no longer busy
 * in the server and its last run is not "running". Real progress, never a
 * timer; the button gives up waiting after GIVE_UP_MS and says so.
 */

import type { RefreshJobResult } from '@/lib/sync/refresh'
import type { LaneFreshness, StoreFreshness } from '@/lib/sync/status'

export const POLL_MS = 3_000
export const GIVE_UP_MS = 4 * 60_000

type Source = 'shopify' | 'facebook'
const SOURCE_WORD: Record<Source, string> = { shopify: 'pedidos', facebook: 'anúncios' }
/** lib/sync/refresh's note for a store with no ad account: normal, not a problem. */
const NO_ACCOUNT = 'Loja sem conta de anúncio'

export interface Lane { storeId: string; storeName: string; source: Source }

/** The lanes a refresh is waiting on: started, queued, merged into a waiting
 *  job, or already running. "fresh" and "skipped" have nothing to wait for. */
export function lanesToWatch(jobs: readonly RefreshJobResult[]): Lane[] {
  return jobs
    .filter((j): j is RefreshJobResult & { source: Source } => j.source === 'shopify' || j.source === 'facebook')
    .filter(j => j.state === 'started' || j.state === 'queued' || j.state === 'merged' || j.state === 'running')
    .map(j => ({ storeId: j.storeId, storeName: j.storeName, source: j.source }))
}

function laneOf(stores: readonly StoreFreshness[], l: Lane): LaneFreshness | null {
  const s = stores.find(x => x.storeId === l.storeId)
  return s ? (l.source === 'shopify' ? s.shopify : s.facebook) : null
}

/** Every watched lane has finished (a lane the status no longer lists has
 *  nothing left to run). */
export function lanesFinished(lanes: readonly Lane[], stores: readonly StoreFreshness[]): boolean {
  return lanes.every(l => {
    const f = laneOf(stores, l)
    return !f || (!f.busy && f.lastStatus !== 'running')
  })
}

/** Watched lanes whose last run ended in error, with the reason. */
export function failedLanes(lanes: readonly Lane[], stores: readonly StoreFreshness[]): (Lane & { message: string | null })[] {
  return lanes
    .map(l => ({ l, f: laneOf(stores, l) }))
    .filter(({ f }) => f?.lastStatus === 'error')
    .map(({ l, f }) => ({ ...l, message: f?.lastMessage ?? null }))
}

const names = (xs: string[]) => {
  const u = [...new Set(xs)]
  return u.length > 3 ? `${u.slice(0, 3).join(', ')} e mais ${u.length - 3}` : u.join(', ')
}

/** One line for the end of a refresh. `gaveUp`: the wait ran out first. */
export function outcomeText(
  jobs: readonly RefreshJobResult[], stores: readonly StoreFreshness[] | null, gaveUp = false,
): { tone: 'ok' | 'warn'; text: string } {
  const lanes = lanesToWatch(jobs)
  const skipped = jobs.filter(j => j.state === 'skipped' && j.note && j.note !== NO_ACCOUNT)
  const skipText = skipped.length
    ? ` Não sincronizou: ${names(skipped.map(j => `${j.source === 'shopify' ? 'pedidos' : 'anúncios'} da ${j.storeName} (${j.note!.toLowerCase()})`))}.`
    : ''
  if (!lanes.length) {
    const fresh = jobs.some(j => j.state === 'fresh')
    return { tone: skipped.length && !fresh ? 'warn' : 'ok', text: (fresh ? 'Já estava em dia: sincronizado há menos de 2 min.' : 'Nada para buscar agora.') + skipText }
  }
  if (gaveUp) {
    return { tone: 'warn', text: `Ainda sincronizando depois de ${Math.round(GIVE_UP_MS / 60_000)} min. Clique em Atualizar de novo daqui a pouco para ver os números novos.${skipText}` }
  }
  const failed = stores ? failedLanes(lanes, stores) : []
  if (failed.length) {
    const what = failed.map(f => `${SOURCE_WORD[f.source]} da ${f.storeName}${f.message ? ` (${f.message})` : ''}`)
    return { tone: 'warn', text: `Atualizado, mas falhou: ${what.join('; ')}.${skipText}` }
  }
  return { tone: skipped.length ? 'warn' : 'ok', text: `Números atualizados.${skipText}` }
}
