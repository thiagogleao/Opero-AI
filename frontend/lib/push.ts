import webpush from 'web-push'
import { query } from './db'

/**
 * Web push to the phones: the owner's, and each partner link's for its own
 * account's stores only (PushAudience).
 *
 * Every send reports how many devices it actually reached, because the callers
 * (alerts, the daily summary, the test button) must not record "sent" when the
 * table is empty or every device refused: production ran for days claiming
 * alerts as sent with zero subscriptions.
 */

let _configured: boolean | null = null

/** Configure web-push once per process. False when the VAPID keys are missing. */
function configure(): boolean {
  if (_configured !== null) return _configured
  const publicKey = process.env.VAPID_PUBLIC_KEY
  const privateKey = process.env.VAPID_PRIVATE_KEY
  if (!publicKey || !privateKey) {
    console.warn('[push] VAPID keys not configured — notifications disabled')
    _configured = false
    return false
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:thiago.garcialeao@gmail.com', publicKey, privateKey)
  _configured = true
  return true
}

/** What a push is about. The service worker chimes only for 'sale'. */
export type PushKind = 'sale' | 'alert' | 'summary' | 'scale' | 'test'

export interface PushPayload {
  title: string
  body: string
  /** What this push is about; the service worker tells the open app, which
   *  plays the cash-register sound only for a sale. */
  kind?: PushKind
  /** Path opened when the notification is tapped, e.g. /m?loja=<id>. */
  url?: string
  /** Groups notifications: a new one with the same tag replaces the previous. */
  tag?: string
  /** Extra data passed through to the service worker. */
  data?: Record<string, unknown>
}

export interface PushResult {
  /** Devices that accepted the message. */
  sent: number
  failed: number
  /** Subscriptions the push service says are gone (404/410), now deleted. */
  pruned: number
  /** Subscriptions refused for credentials (401/403): usually a VAPID key that
   *  changed after the device subscribed. Kept, because a wrong key on the
   *  server would otherwise wipe every device; the device must resubscribe. */
  rejected: number
  /** Subscriptions on file when the send started. */
  devices: number
  /** The partner phones among them, per Opero account (viewer_user_id): what
   *  a partner's alerts sheet may show, never the owner's own devices. */
  accounts: Record<string, { sent: number; devices: number }>
}

const NOTHING: PushResult = { sent: 0, failed: 0, pruned: 0, rejected: 0, devices: 0, accounts: {} }

/** Whether this server can send pushes at all (its VAPID keys are set): with
 *  them missing, pushDeviceCount reads 0 whatever is subscribed, and the
 *  screens must say "sem chave de push", not "nenhum aparelho inscrito". */
export function pushKeysConfigured(): boolean {
  return configure()
}

// ─── Audiences ────────────────────────────────────────────────────────────────
//
// A device belongs to whoever unlocked the phone it subscribed from
// (push_subscriptions.viewer_user_id): NULL for the owner (opero_m), the Opero
// account's user id for a partner link (opero_p). The owner hears every
// store; a partner only the stores of its own account. Nothing is ever sent
// "to every device": a store's event goes to the owner and that store's
// account, a summary to exactly the audience it was built for.
//
// A partner device is also bound to the link it subscribed under
// (partner_link_id) and is heard only while that link is live: revoking one
// link (scripts/partner_links.mjs revoke) silences that person's phones and
// no other link's of the same account. A partner row with no link is never
// sent to.

/** Who a push is for. */
export type PushAudience =
  /** The owner's phones only (the owner-wide summary, the test button). */
  | { kind: 'owner' }
  /** One partner account's phones only (that account's own summary). */
  | { kind: 'partner'; userId: string }
  /** An event of one store: the owner's phones plus the phones of the store's
   *  account. `account` is accountOfStore(store); when absent it is read from
   *  tenants (a store not on file then reaches the owner only). */
  | { kind: 'store'; storeId: string; account?: string }

/** The Opero account a store belongs to, as lib/access listStores scopes a
 *  partner: tenants.user_id, or the store's own id when user_id is empty
 *  (`t.user_id = $1 OR (t.user_id IS NULL AND t.id = $1)`). */
export function accountOfStore(store: { id: string; userId?: string | null; user_id?: string | null }): string {
  return store.userId ?? store.user_id ?? store.id
}

/** A partner row whose link is on file, not revoked, and of the row's own
 *  account. Only inside a query FROM push_subscriptions. */
export const LIVE_PARTNER_LINK = `partner_link_id IN (SELECT l.id FROM mobile_partner_links l
            WHERE l.revoked_at IS NULL AND l.user_id = push_subscriptions.viewer_user_id)`

/** WHERE clause (and its parameters) selecting an audience's subscriptions. */
export function audienceWhere(a: PushAudience): { where: string; params: unknown[] } {
  if (a.kind === 'owner') return { where: 'viewer_user_id IS NULL', params: [] }
  if (a.kind === 'partner') return { where: `(viewer_user_id = $1 AND ${LIVE_PARTNER_LINK})`, params: [a.userId] }
  if (a.account) return { where: `(viewer_user_id IS NULL OR (viewer_user_id = $1 AND ${LIVE_PARTNER_LINK}))`, params: [a.account] }
  return {
    where: `(viewer_user_id IS NULL OR (viewer_user_id =
             (SELECT COALESCE(t.user_id, t.id) FROM tenants t WHERE t.id = $1) AND ${LIVE_PARTNER_LINK}))`,
    params: [a.storeId],
  }
}

/** Every device a push could reach: the owner's, and partners' on a live link. */
const ANY_LIVE = `(viewer_user_id IS NULL OR ${LIVE_PARTNER_LINK})`

/** The column is added by migrate.js; until it runs every device on file was
 *  subscribed by the owner (a partner could not subscribe without it). */
const missingColumn = (e: unknown) => (e as { code?: string })?.code === '42703'

/**
 * Devices a push would reach right now (0 when VAPID is not configured).
 * Without an audience: every device that can be told anything (the owner's,
 * and partners' on a live link). With one: that audience's devices.
 */
export async function pushDeviceCount(audience?: PushAudience): Promise<number> {
  if (!configure()) return 0
  const { where, params } = audience ? audienceWhere(audience) : { where: ANY_LIVE, params: [] }
  try {
    const rows = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE ${where}`, params)
    return Number(rows[0]?.n ?? 0)
  } catch (err) {
    if (!missingColumn(err)) throw err
    // Not migrated: no partner device can be told; the owner's are read
    // without the link (or, before viewer_user_id, every device on file).
    if (audience?.kind === 'partner') return 0
    if (audience?.kind !== 'owner') return pushDeviceCount({ kind: 'owner' })
    const rows = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM push_subscriptions`)
    return Number(rows[0]?.n ?? 0)
  }
}

/** Whether this endpoint is on file, so a device can tell a lost subscription
 *  from a working one and subscribe again. With `viewerUserId` (null = the
 *  owner), only a row of that audience counts: a phone whose subscription
 *  was made under another credential subscribes again and is re-scoped. A
 *  partner's row counts only under the same link (`partnerLinkId`), so a
 *  phone handed a new link re-binds its subscription to it. */
export async function isKnownEndpoint(
  endpoint: string, viewerUserId?: string | null, partnerLinkId: number | null = null,
): Promise<boolean> {
  if (viewerUserId === undefined) {
    const rows = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE endpoint = $1`, [endpoint])
    return Number(rows[0]?.n ?? 0) > 0
  }
  if (viewerUserId !== null) {
    if (partnerLinkId === null) return false
    try {
      const rows = await query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM push_subscriptions
          WHERE endpoint = $1 AND viewer_user_id = $2 AND partner_link_id = $3`, [endpoint, viewerUserId, partnerLinkId])
      return Number(rows[0]?.n ?? 0) > 0
    } catch (err) {
      if (!missingColumn(err)) throw err
      return false
    }
  }
  try {
    const rows = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM push_subscriptions
        WHERE endpoint = $1 AND viewer_user_id IS NOT DISTINCT FROM $2::text`, [endpoint, viewerUserId])
    return Number(rows[0]?.n ?? 0) > 0
  } catch (err) {
    if (!missingColumn(err)) throw err
    return viewerUserId === null ? isKnownEndpoint(endpoint) : false
  }
}

/** Register or refresh a device's subscription for its viewer (null = the
 *  owner) and, for a partner, the link it came in through. A device
 *  re-unlocked under another credential is re-scoped: the audience and the
 *  link are overwritten on conflict, never taken from the request body. */
export async function savePushSubscription(
  sub: { endpoint: string; p256dh: string; auth: string; userAgent: string | null },
  viewerUserId: string | null,
  partnerLinkId: number | null = null,
): Promise<void> {
  // A partner row with no link would never be sent to: refuse it instead.
  if (viewerUserId !== null && partnerLinkId === null) throw new Error('a partner subscription needs its link')
  try {
    await query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, viewer_user_id, partner_link_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE
         SET p256dh = $2, auth = $3, user_agent = $4, viewer_user_id = $5, partner_link_id = $6`,
      [sub.endpoint, sub.p256dh, sub.auth, sub.userAgent, viewerUserId, viewerUserId === null ? null : partnerLinkId],
    )
  } catch (err) {
    // Before the migration only the owner can subscribe: a partner's phone
    // must never land in the table as an owner device.
    if (!missingColumn(err) || viewerUserId !== null) throw err
    await query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE
         SET p256dh = $2, auth = $3, user_agent = $4`,
      [sub.endpoint, sub.p256dh, sub.auth, sub.userAgent],
    )
  }
}

/** Unregister a device, only when it belongs to this viewer (null = owner). */
export async function deletePushSubscription(endpoint: string, viewerUserId: string | null): Promise<void> {
  try {
    await query(
      `DELETE FROM push_subscriptions WHERE endpoint = $1 AND viewer_user_id IS NOT DISTINCT FROM $2::text`,
      [endpoint, viewerUserId])
  } catch (err) {
    if (!missingColumn(err) || viewerUserId !== null) throw err
    await query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint])
  }
}

/** Partner accounts with at least one subscribed phone on a live link (their
 *  own daily summary goes to them). Empty before the migration. */
export async function partnerAudiences(): Promise<string[]> {
  if (!configure()) return []
  try {
    const rows = await query<{ viewer_user_id: string }>(
      `SELECT DISTINCT viewer_user_id FROM push_subscriptions
        WHERE viewer_user_id IS NOT NULL AND ${LIVE_PARTNER_LINK}
        ORDER BY viewer_user_id`)
    return rows.map(r => r.viewer_user_id)
  } catch (err) {
    if (missingColumn(err)) return []
    throw err
  }
}

type SubRow = { endpoint: string; p256dh: string; auth: string; viewer_user_id?: string | null }

async function subscriptionsOf(audience: PushAudience): Promise<SubRow[]> {
  const { where, params } = audienceWhere(audience)
  try {
    return await query<SubRow>(`SELECT endpoint, p256dh, auth, viewer_user_id FROM push_subscriptions WHERE ${where}`, params)
  } catch (err) {
    if (!missingColumn(err)) throw err
    // Not migrated: no partner device is heard; the owner's are read without
    // the link (or, before viewer_user_id, every device on file is the owner's).
    if (audience.kind === 'partner') return []
    if (audience.kind === 'store') return subscriptionsOf({ kind: 'owner' })
    return query<SubRow>(`SELECT endpoint, p256dh, auth FROM push_subscriptions`)
  }
}

/**
 * Send a notification to one audience's devices (PushAudience).
 * Subscriptions the push service has dropped (404/410: app uninstalled,
 * permission revoked) are deleted. Only the endpoints that accepted the
 * message get their last_used_at stamped.
 */
export async function sendPush(audience: PushAudience, payload: PushPayload): Promise<PushResult> {
  if (!configure()) return NOTHING

  const subs = await subscriptionsOf(audience)
  if (subs.length === 0) return NOTHING

  const body = JSON.stringify(payload)
  const ok: string[] = []
  const dead: string[] = []
  let failed = 0
  let rejected = 0
  const accounts: PushResult['accounts'] = {}
  for (const sub of subs) {
    if (sub.viewer_user_id) (accounts[sub.viewer_user_id] ??= { sent: 0, devices: 0 }).devices++
  }

  await Promise.all(subs.map(async sub => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
        { TTL: 3600, urgency: 'high' },
      )
      ok.push(sub.endpoint)
      if (sub.viewer_user_id) accounts[sub.viewer_user_id].sent++
    } catch (err) {
      failed++
      const status = (err as { statusCode?: number }).statusCode
      if (status === 410 || status === 404) dead.push(sub.endpoint)
      else if (status === 401 || status === 403) {
        rejected++
        console.error('[push] subscription refused the VAPID credentials; the device must subscribe again', status)
      } else console.error('[push] send failed:', status, (err as Error).message)
    }
  }))

  if (dead.length) {
    await query(`DELETE FROM push_subscriptions WHERE endpoint = ANY($1::text[])`, [dead])
    console.log(`[push] pruned ${dead.length} dead subscription(s)`)
  }
  if (ok.length) {
    await query(`UPDATE push_subscriptions SET last_used_at = NOW() WHERE endpoint = ANY($1::text[])`, [ok])
  }

  return { sent: ok.length, failed, pruned: dead.length, rejected, devices: subs.length, accounts }
}
