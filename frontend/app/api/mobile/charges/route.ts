import { unauthorized } from '@/lib/mobileAuth'
import { mobileViewer } from '@/lib/mobileViewer'
import { listStores } from '@/lib/access'
import { viewerStoresOf } from '@/lib/views/periodFacts'
import { echoOf, parseMobilePeriod, selectStores, StoreSelectionError } from '@/lib/views/mobile'
import { detailWindow } from '@/lib/views/mobileDetail'
import { ACCOUNT_CHARGES_PARTNER_VISIBLE, loadAccountCash } from '@/lib/views/accountCash'
import type { MobileChargesResponse } from '@/app/m/_lib/charges'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * "Resultado da conta" on the phone: GET /api/mobile/charges?store=&period=&from=&to=
 *
 *  store, period, from, to  exactly as GET /api/mobile (same presets, same
 *          store selection, a custom period needs both dates).
 *
 * Answers with app/m/_lib/charges.ts MobileChargesResponse: the request echoed,
 * the window (the detail tabs' one: a single store on its own clock) and
 * lib/views/accountCash AccountCashView, with every account of the selected
 * stores whole and its charge list. `view` is null when there is nothing to
 * show (an archived store, no account, tables not set up).
 *
 * Fetched by the card under the number band when the selection changes or an
 * Atualizar finishes, never by the 45 s poll.
 *
 * Owner only while ACCOUNT_CHARGES_PARTNER_VISIBLE is off: the lists carry
 * bank rows, and a partner link gets the plain 404 (the card is not drawn for
 * it). With the flag on, a partner would get its own account only.
 */
export async function GET(req: Request) {
  const viewer = await mobileViewer(req)
  if (!viewer) return unauthorized()
  if (viewer.kind === 'partner' && !ACCOUNT_CHARGES_PARTNER_VISIBLE) return unauthorized()

  const sp = new URL(req.url).searchParams
  const parsed = parseMobilePeriod(sp)
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400 })

  try {
    const now = new Date() // clock-ok: the request instant the window and the account result use
    const visible = await listStores(viewer, { includeArchived: true })
    const { key, stores } = selectStores(sp.get('store'), visible)
    const v = parsed.value
    const w = detailWindow(
      { period: v.kind === 'preset' ? v.preset : 'custom', from: v.kind === 'dates' ? v.from : null, to: v.kind === 'dates' ? v.to : null },
      stores, await viewerStoresOf(stores), now,
    )
    // An archived store is consultation only: its account's live stores are
    // not what is on screen, so no account figure is drawn under it.
    const view = w.consultOnly ? null : await loadAccountCash(viewer, stores, w.range, now)
    const body: MobileChargesResponse = {
      request: echoOf(key, v),
      generatedAt: now.toISOString(),
      range: w.range,
      rangeLabel: w.rangeLabel,
      view,
    }
    return Response.json(body, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof StoreSelectionError) return Response.json({ error: err.message }, { status: err.status })
    console.error('[mobile/charges] failed', err)
    return Response.json({ error: 'Falha ao carregar as cobranças' }, { status: 500 })
  }
}
