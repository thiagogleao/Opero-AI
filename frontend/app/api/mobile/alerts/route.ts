import { mobileAuthOk, unauthorized } from '@/lib/mobileAuth'
import {
  AlertConfigError, getAlertConfig, loadRecentAlerts, saveAlertConfig, runAlertChecks, sendDailySummary,
  type AlertsGetResponse, type AlertsTestResponse,
} from '@/lib/alerts'
import { pushDeviceCount, pushKeysConfigured } from '@/lib/push'
import { listStores, type Viewer } from '@/lib/access'
import { mobileViewer } from '@/lib/mobileViewer'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** The phones this viewer's own pushes reach: the owner's for the owner
 *  (what the owner's summary and test reach: a partner's phone must not hide
 *  "nenhum aparelho inscrito" from the owner), the account's phones on a
 *  live link for a partner. 0 without push keys. */
function deviceCount(viewer: Viewer): Promise<number> {
  return pushDeviceCount(viewer.kind === 'owner' ? { kind: 'owner' } : { kind: 'partner', userId: viewer.userId })
    .catch(() => 0)
}

/** Current thresholds, what fired lately (and what each reached), how many
 *  devices would hear it, and whether this server can send pushes at all.
 *
 *  A partner link reads it too, scoped: only its account's stores' alerts
 *  (never the all-store summary rows), its own phones, and the thresholds
 *  read-only (POST stays owner-only). */
export async function GET(req: Request) {
  const viewer = await mobileViewer(req)
  if (!viewer) return unauthorized()

  const [config, devices, stores] = await Promise.all([
    getAlertConfig(),
    deviceCount(viewer),
    listStores(viewer, { includeArchived: true }),
  ])
  // Each row says what it reached ("entregue a 2 aparelhos", "não entregue"):
  // a row is a once-a-day claim, not a delivery receipt.
  // A partner: rows of its own stores only, chosen in SQL before the limit
  // (other accounts' alerts must not crowd them out), each saying what it
  // reached on this account's phones only. A row's title names its store and
  // figures, and the '*' summary covers every store, so filtering by name is
  // not enough; the filter below stays as a second guard.
  const mine = new Set(stores.map(s => s.id))
  const all = await loadRecentAlerts(
    new Map(stores.map(s => [s.id, s.name])), undefined,
    viewer.kind === 'owner' ? {} : { storeIds: [...mine] })
  const recent = viewer.kind === 'owner' ? all : all.filter(r => r.storeId !== null && mine.has(r.storeId))

  const body: AlertsGetResponse = { config, recent, devices, pushKeys: pushKeysConfigured() }
  return Response.json(body, { headers: { 'Cache-Control': 'no-store' } })
}

/**
 * Save thresholds, or fire something on demand.
 *
 * `action: 'test'` bypasses the hour and the once-a-day claim so the button
 * proves the whole path, and answers with the devices actually reached — not
 * with how many alerts were evaluated.
 *
 * Owner only (mobileAuthOk, never a partner link): the settings are global and
 * 'test' / 'summary' fire for every store. A partner gets the plain 404.
 */
export async function POST(req: Request) {
  if (!(await mobileAuthOk(req))) return unauthorized()

  const body = await req.json().catch(() => null) as { action?: unknown; config?: unknown } | null
  if (!body || typeof body !== 'object') return Response.json({ error: 'Corpo inválido' }, { status: 400 })

  // The owner's test reaches the owner's phones only (ownerOnly): a partner's
  // phone hears its stores' real alerts, never the owner's test runs.
  if (body.action === 'test') {
    const devices = await pushDeviceCount({ kind: 'owner' })
    const alerts = await runAlertChecks({ force: true, ownerOnly: true })
    const summary = await sendDailySummary({ force: true, ownerOnly: true })
    const res: AlertsTestResponse = { tested: true, devices, pushKeys: pushKeysConfigured(), alerts, summary }
    return Response.json(res)
  }

  if (body.action === 'summary') {
    return Response.json(await sendDailySummary({ force: true, ownerOnly: true }))
  }

  if (body.action !== undefined) return Response.json({ error: 'Ação desconhecida' }, { status: 400 })

  try {
    const config = await saveAlertConfig(body.config ?? {})
    return Response.json({ config })
  } catch (err) {
    if (err instanceof AlertConfigError) return Response.json({ error: 'Valores inválidos', problems: err.problems }, { status: 400 })
    throw err
  }
}
