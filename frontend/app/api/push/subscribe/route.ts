import { unauthorized } from '@/lib/mobileAuth'
import { mobileViewer } from '@/lib/mobileViewer'
import type { Viewer } from '@/lib/access'
import { deletePushSubscription, isKnownEndpoint, pushDeviceCount, savePushSubscription } from '@/lib/push'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * A phone's push subscription, bound to whoever unlocked the phone: the owner
 * (opero_m / x-mobile-token, viewer_user_id NULL) or a partner link (opero_p,
 * viewer_user_id = its Opero account). The audience always comes from the
 * session, never from the body, and each call only touches or reports the
 * caller's own rows.
 */

/** A push endpoint is an https URL handed out by the browser's push service. */
function validEndpoint(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2000) return false
  try { return new URL(v).protocol === 'https:' } catch { return false }
}
const validKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 300

/** push_subscriptions.viewer_user_id of this viewer: null for the owner. */
const audienceId = (viewer: Viewer): string | null => (viewer.kind === 'partner' ? viewer.userId : null)

/** push_subscriptions.partner_link_id: the link a partner came in through. */
const linkOf = (viewer: Viewer): number | null => (viewer.kind === 'partner' ? viewer.linkId ?? null : null)

/** The devices this viewer's own pushes reach: the owner's phones for the
 *  owner (what the owner's summary and test reach; a partner's phone does
 *  not tell the owner it can be reached), a partner's own phones for a partner. */
const devicesOf = (viewer: Viewer) =>
  pushDeviceCount(viewer.kind === 'partner' ? { kind: 'partner', userId: viewer.userId } : { kind: 'owner' })

/** Register (or refresh) this device's push subscription. */
export async function POST(req: Request) {
  const viewer = await mobileViewer(req)
  if (!viewer) return unauthorized()

  const body = await req.json().catch(() => null) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null
  const endpoint = body?.endpoint
  const p256dh = body?.keys?.p256dh
  const auth = body?.keys?.auth
  if (!validEndpoint(endpoint) || !validKey(p256dh) || !validKey(auth)) {
    return Response.json({ error: 'Inscrição inválida' }, { status: 400 })
  }

  await savePushSubscription(
    { endpoint, p256dh, auth, userAgent: req.headers.get('user-agent')?.slice(0, 300) ?? null },
    audienceId(viewer),
    linkOf(viewer),
  )

  return Response.json({ ok: true, devices: await devicesOf(viewer) })
}

/** Unregister this device (only a row of the caller's own audience). */
export async function DELETE(req: Request) {
  const viewer = await mobileViewer(req)
  if (!viewer) return unauthorized()
  const body = await req.json().catch(() => null) as { endpoint?: unknown } | null
  if (!validEndpoint(body?.endpoint)) return Response.json({ error: 'Endpoint ausente' }, { status: 400 })
  await deletePushSubscription(body.endpoint, audienceId(viewer))
  return Response.json({ ok: true })
}

/**
 * Registered device count, the public VAPID key the browser needs to
 * subscribe, and — with ?endpoint= — whether this device's subscription is
 * still on file for this viewer. A device whose permission is "granted" but
 * whose row was pruned (or was made under another credential) must subscribe
 * again; without this it cannot tell.
 */
export async function GET(req: Request) {
  const viewer = await mobileViewer(req)
  if (!viewer) return unauthorized()
  const endpoint = new URL(req.url).searchParams.get('endpoint')
  const [devices, known] = await Promise.all([
    devicesOf(viewer),
    validEndpoint(endpoint) ? isKnownEndpoint(endpoint, audienceId(viewer), linkOf(viewer)) : Promise.resolve(null),
  ])
  return Response.json(
    { devices, vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? null, known },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
