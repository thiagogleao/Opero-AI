/**
 * /m (app/m/page.tsx) per viewer: the owner gets every store, a partner link
 * its account's stores and its account name, nobody the "Acesso restrito"
 * gate. The client is never handed a user id. All ids are fake.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoreRef } from '@/lib/access'

const ctl = vi.hoisted(() => ({
  viewer: null as null | { kind: 'owner' } | { kind: 'partner'; userId: string },
  listed: [] as unknown[],
  paired: [] as string[][],
}))

const STORES: StoreRef[] = [
  { id: 'loja-a1', name: 'Loja A1', shopName: 'Loja A1', domain: 'a1', timezone: 'America/Sao_Paulo', archived: false, userId: 'user_fake_a' },
  { id: 'loja-a-arq', name: 'Loja A Arq', shopName: 'Loja A Arq', domain: 'a3', timezone: 'America/Sao_Paulo', archived: true, userId: 'user_fake_a' },
  { id: 'loja-b1', name: 'Loja B1', shopName: 'Loja B1', domain: 'b1', timezone: 'America/Belem', archived: false, userId: 'user_fake_b' },
]

vi.mock('@/lib/mobileViewer', () => ({
  mobileViewer: async () => ctl.viewer,
  partnerAccountName: async (userId: string) => (userId === 'user_fake_a' ? 'Conta A' : 'Sua conta'),
}))
vi.mock('@/lib/access', () => ({
  listStores: async (viewer: { kind: string; userId?: string }) => {
    ctl.listed.push(viewer)
    return viewer.kind === 'owner' ? STORES : STORES.filter(s => s.userId === viewer.userId)
  },
}))
vi.mock('@/lib/views/periodFacts', async () => {
  const { viewerStores } = await vi.importActual<typeof import('@/lib/period')>('@/lib/period')
  return {
    viewerStoresOf: async (list: StoreRef[]) =>
      viewerStores(list.map(s => ({ id: s.id, name: s.name, timezone: s.timezone, archived: s.archived, archivedAt: s.archived ? '2026-11-01T12:00:00.000Z' : null }))),
  }
})
vi.mock('@/components/portfolio/data', () => ({
  SHARED_LOOKBACK_DAYS: 90,
  loadSharedPairs: async (stores: StoreRef[]) => { ctl.paired.push(stores.map(s => s.id)); return [] },
}))
vi.mock('@/lib/views/portfolio', () => ({ loadFirstOrderDates: async () => new Map() }))
vi.mock('../../MobileApp', () => ({ default: () => null }))
vi.mock('../../m.module.css', () => ({ default: {} }))

const { default: MobilePage } = await import('../../page')

interface Props { stores: { id: string }[]; archived: { id: string }[]; viewer: unknown; sharedAds: Promise<unknown> }
const render = async () => (await MobilePage()) as unknown as { props: Props }

beforeEach(() => { ctl.viewer = null; ctl.listed.length = 0; ctl.paired.length = 0 })

describe('/m per viewer', () => {
  it('a partner link: its stores, its account name, no user id', async () => {
    ctl.viewer = { kind: 'partner', userId: 'user_fake_a' }
    const el = await render()
    await el.props.sharedAds
    expect(el.props.viewer).toEqual({ kind: 'partner', accountName: 'Conta A' })
    expect(el.props.stores.map(s => s.id)).toEqual(['loja-a1'])
    expect(el.props.archived.map(s => s.id)).toEqual(['loja-a-arq'])
    expect(ctl.paired).toEqual([['loja-a1']])
    const { sharedAds: _, ...rest } = el.props
    expect(JSON.stringify(rest)).not.toContain('user_fake')
    expect(JSON.stringify(rest)).not.toContain('loja-b1')
  })

  it('the owner: every store', async () => {
    ctl.viewer = { kind: 'owner' }
    const el = await render()
    expect(el.props.viewer).toEqual({ kind: 'owner' })
    expect(el.props.stores.map(s => s.id)).toEqual(['loja-a1', 'loja-b1'])
  })

  it('nobody: the gate, and no store is listed', async () => {
    const el = await render()
    expect(el.props).not.toHaveProperty('viewer')
    expect(ctl.listed).toEqual([])
  })
})
