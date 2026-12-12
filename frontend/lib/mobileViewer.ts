import { cookies } from 'next/headers'
import { query } from './db'
import { hasMobileSession, mobileAuthOk } from './mobileAuth'
import { listStores, type Viewer } from './access'
import { hashPartnerToken, isPartnerTokenShape, lookupPartnerLink, PARTNER_COOKIE, touchPartnerLink } from './partnerLinks'

/**
 * Who is looking at the phone app (/m and /api/mobile/*).
 *
 *  - the owner: the opero_m cookie or the x-mobile-token header
 *    (lib/mobileAuth), exactly as before — every store;
 *  - a partner: the opero_p cookie of a partner link (lib/partnerLinks) that
 *    is on file and not revoked — the stores of that link's Opero account,
 *    exactly what listStores({ kind: 'partner', userId }) returns;
 *  - nobody (null): the route answers its plain 404.
 *
 * The owner wins when a device holds both. This is for the phone surface only:
 * the desktop site (lib/access getViewer, proxy.ts) never reads opero_p, and
 * owner-only routes (Finanças, alert settings, push test, /api/desktop) keep
 * checking mobileAuthOk, so a partner gets their plain 404.
 */

/** How long a link's state is trusted in this process: a revocation takes
 *  effect within this window. */
const CACHE_MS = 60_000
const CACHE_MAX = 500
const cache = new Map<string, { userId: string | null; linkId: number | null; at: number }>()

/** Forget every cached link (tests; nothing else needs it). */
export function forgetPartnerLinkCache(): void {
  cache.clear()
}

/**
 * The partner a raw opero_p value stands for, or null (unknown shape, no such
 * link, revoked). Fails closed: a database error is null and is not cached.
 */
export async function partnerViewerOf(token: string | null | undefined, now: number = Date.now()): Promise<Viewer | null> { // clock-ok: cache age only
  if (!isPartnerTokenShape(token)) return null
  const hash = hashPartnerToken(token)
  const hit = cache.get(hash)
  if (hit && now - hit.at < CACHE_MS) return asPartner(hit.userId, hit.linkId)

  let link
  try {
    link = await lookupPartnerLink(hash)
  } catch (err) {
    console.error('[mobile] partner link lookup failed:', (err as Error).message)
    return null
  }
  const userId = link && !link.revoked && link.userId ? link.userId : null
  const linkId = userId && link && Number.isInteger(link.id) ? link.id : null
  if (cache.size >= CACHE_MAX) {
    for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k)
    if (cache.size >= CACHE_MAX) cache.clear()
  }
  cache.set(hash, { userId, linkId, at: now })
  // At most once a minute per process: when the link was last used.
  if (userId && link) void touchPartnerLink(link.id)
  return asPartner(userId, linkId)
}

/** The partner viewer, carrying the link it came in through (push
 *  subscriptions are bound to it: lib/push). */
function asPartner(userId: string | null, linkId: number | null): Viewer | null {
  if (!userId) return null
  return linkId === null ? { kind: 'partner', userId } : { kind: 'partner', userId, linkId }
}

/**
 * The viewer of this phone request. Pass the Request in a route handler (so the
 * owner's x-mobile-token header counts); a server page calls it without one.
 */
export async function mobileViewer(req?: Request): Promise<Viewer | null> {
  if (req ? await mobileAuthOk(req) : await hasMobileSession()) return { kind: 'owner' }
  let raw: string | undefined
  try {
    raw = (await cookies()).get(PARTNER_COOKIE)?.value
  } catch {
    return null // outside a request
  }
  return raw ? partnerViewerOf(raw) : null
}

/** What a viewer's phone covers: the account (null = the owner, every store)
 *  and the ids of the stores it may see, archived ones included. */
export interface MobileAudience {
  /** push_subscriptions.viewer_user_id: null for the owner. */
  viewerUserId: string | null
  storeIds: string[]
}

export async function audienceOf(viewer: Viewer): Promise<MobileAudience> {
  const stores = await listStores(viewer, { includeArchived: true })
  return { viewerUserId: viewer.kind === 'partner' ? viewer.userId : null, storeIds: stores.map(s => s.id) }
}

/** A stable key per viewer (in-flight caches, claims): 'owner' or 'partner:<userId>'. */
export function viewerKey(viewer: Viewer): string {
  return viewer.kind === 'owner' ? 'owner' : `partner:${viewer.userId}`
}

export const PARTNER_ACCOUNT_FALLBACK = 'Sua conta'

/** The Opero account's name (opero_accounts.name) for a partner's header;
 *  'Sua conta' when it is not on file or the read fails. */
export async function partnerAccountName(userId: string): Promise<string> {
  try {
    const rows = await query<{ name: string | null }>(`SELECT name FROM opero_accounts WHERE user_id = $1`, [userId])
    const name = rows[0]?.name?.trim()
    return name || PARTNER_ACCOUNT_FALLBACK
  } catch {
    return PARTNER_ACCOUNT_FALLBACK
  }
}
