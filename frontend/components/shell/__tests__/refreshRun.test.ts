import { describe, expect, it } from 'vitest'
import type { RefreshJobResult } from '@/lib/sync/refresh'
import type { LaneFreshness, StoreFreshness } from '@/lib/sync/status'
import { failedLanes, lanesFinished, lanesToWatch, outcomeText } from '../refreshRun'

const job = (storeId: string, source: RefreshJobResult['source'], state: RefreshJobResult['state'], note?: string): RefreshJobResult =>
  ({ storeId, storeName: storeId.toUpperCase(), source, state, from: null, to: null, note })

const lane = (over: Partial<LaneFreshness> = {}): LaneFreshness => ({
  lastSuccessAt: '2026-11-30T12:00:00Z', lastAttemptAt: '2026-11-30T12:00:00Z', lastStatus: 'success',
  lastMessage: null, busy: false, staleness: 'ok', ...over,
})

const store = (storeId: string, shopify: LaneFreshness | null, facebook: LaneFreshness | null): StoreFreshness =>
  ({ storeId, lastOrderAt: null, shopify, facebook, structure: null, accounts: [] })

describe('lanesToWatch', () => {
  it('waits on started, queued, merged and already running lanes, not on fresh, skipped or structure', () => {
    const jobs = [
      job('a', 'shopify', 'started'), job('a', 'facebook', 'queued'), job('b', 'shopify', 'merged'),
      job('b', 'facebook', 'running'), job('c', 'shopify', 'fresh'), job('c', 'facebook', 'skipped', 'Loja sem conta de anúncio'),
      job('d', 'structure', 'started'),
    ]
    expect(lanesToWatch(jobs).map(l => `${l.storeId}:${l.source}`)).toEqual(['a:shopify', 'a:facebook', 'b:shopify', 'b:facebook'])
  })
})

describe('lanesFinished', () => {
  const lanes = lanesToWatch([job('a', 'shopify', 'started'), job('a', 'facebook', 'started')])
  it('is false while any watched lane is busy or its last run is still running', () => {
    expect(lanesFinished(lanes, [store('a', lane({ busy: true }), lane())])).toBe(false)
    expect(lanesFinished(lanes, [store('a', lane(), lane({ lastStatus: 'running' }))])).toBe(false)
  })
  it('is true once every watched lane is idle, whatever the outcome', () => {
    expect(lanesFinished(lanes, [store('a', lane(), lane({ lastStatus: 'error' }))])).toBe(true)
  })
  it('does not wait forever on a lane the status no longer lists', () => {
    expect(lanesFinished(lanes, [store('a', lane(), null)])).toBe(true)
    expect(lanesFinished(lanes, [])).toBe(true)
  })
})

describe('outcomeText', () => {
  it('says the numbers were updated when every run succeeded', () => {
    const jobs = [job('a', 'shopify', 'started')]
    expect(outcomeText(jobs, [store('a', lane(), null)])).toEqual({ tone: 'ok', text: 'Números atualizados.' })
  })
  it('names the store and source of a failed run, with its reason', () => {
    const jobs = [job('a', 'shopify', 'started'), job('a', 'facebook', 'started')]
    const st = [store('a', lane(), lane({ lastStatus: 'error', lastMessage: 'token expirado' }))]
    expect(failedLanes(lanesToWatch(jobs), st)).toHaveLength(1)
    expect(outcomeText(jobs, st)).toEqual({ tone: 'warn', text: 'Atualizado, mas falhou: anúncios da A (token expirado).' })
  })
  it('says it was already fresh when nothing had to run', () => {
    const r = outcomeText([job('a', 'shopify', 'fresh'), job('a', 'facebook', 'fresh')], null)
    expect(r).toEqual({ tone: 'ok', text: 'Já estava em dia: sincronizado há menos de 2 min.' })
  })
  it('names a lane skipped for a real problem, with its reason', () => {
    const r = outcomeText([job('a', 'shopify', 'started'), job('b', 'facebook', 'skipped', 'Conta de anúncio desativada ou pausada')], [store('a', lane(), null)])
    expect(r.tone).toBe('warn')
    expect(r.text).toBe('Números atualizados. Não sincronizou: anúncios da B (conta de anúncio desativada ou pausada).')
  })
  it('does not report a store that simply has no ad account', () => {
    const r = outcomeText([job('a', 'shopify', 'started'), job('a', 'facebook', 'skipped', 'Loja sem conta de anúncio')], [store('a', lane(), null)])
    expect(r).toEqual({ tone: 'ok', text: 'Números atualizados.' })
  })
  it('says it is still syncing when the wait ran out', () => {
    const r = outcomeText([job('a', 'shopify', 'started')], [store('a', lane({ busy: true }), null)], true)
    expect(r).toEqual({ tone: 'warn', text: 'Ainda sincronizando depois de 4 min. Clique em Atualizar de novo daqui a pouco para ver os números novos.' })
  })
})
