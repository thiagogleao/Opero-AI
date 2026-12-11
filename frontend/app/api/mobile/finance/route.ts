import { mobileAuthOk, unauthorized } from '@/lib/mobileAuth'
import { applyFinanceAction, FinanceInputError, loadFinance } from '@/lib/finance'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * The owner's Finanças (lib/finance/core.ts).
 *
 * GET                                  → FinanceState: operations with their
 *                                        lines, entries, daily history, totals
 *                                        (`?fresh=1` reads Meta again)
 * GET ?view=expenses&month=YYYY-MM     → the month's spending by category
 *     [&mine=1]                          (`mine`: the owner's part only)
 * GET ?view=bridge&from=…&to=…         → Opero's profit against the real
 *                                        growth of the money, per operation
 * POST { action, … }                   → one change (see applyFinanceAction),
 *                                        answered with the new state and
 *                                        `result` when the action returns data
 *
 * Owner only, like the rest of /api/mobile: this is personal money. The PC's
 * scheduled task posts `push` here with the same owner token.
 */
export async function GET(req: Request) {
  if (!(await mobileAuthOk(req))) return unauthorized()
  const sp = new URL(req.url).searchParams
  try {
    const view = sp.get('view')
    if (view === 'expenses') {
      const month = sp.get('month') ?? ''
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return Response.json({ error: 'mês inválido (AAAA-MM)' }, { status: 400 })
      const { monthlyExpenses } = await import('@/lib/finance/transactions')
      return Response.json(await monthlyExpenses(month, { mine: sp.get('mine') === '1' }))
    }
    if (view === 'bridge') {
      const from = sp.get('from') ?? '', to = sp.get('to') ?? ''
      const iso = /^\d{4}-\d{2}-\d{2}$/
      if (!iso.test(from) || !iso.test(to) || from > to) return Response.json({ error: 'período inválido' }, { status: 400 })
      const { profitBridge } = await import('@/lib/finance/bridge')
      return Response.json(await profitBridge(from, to))
    }
    if (view) return Response.json({ error: 'visão desconhecida' }, { status: 400 })
    return Response.json(await loadFinance({ freshMeta: sp.get('fresh') === '1' }))
  } catch (err) {
    console.error('[finance] GET falhou:', err)
    return Response.json({ error: 'Finanças indisponível' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  if (!(await mobileAuthOk(req))) return unauthorized()
  // A JSON body needs a CORS preflight from any other origin, so a page
  // elsewhere cannot post here with the owner's cookie.
  if (!(req.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return Response.json({ error: 'envie JSON' }, { status: 415 })
  }
  let body: unknown
  try { body = await req.json() } catch { return Response.json({ error: 'JSON inválido' }, { status: 400 }) }
  try {
    const result = await applyFinanceAction(body)
    // Parsing a supplier message saves nothing: answer with the preview only.
    if ((body as { action?: unknown })?.action === 'parseSupplier') return Response.json({ result })
    return Response.json({ ...(await loadFinance()), result: result ?? null })
  } catch (err) {
    if (err instanceof FinanceInputError) return Response.json({ error: err.message }, { status: 400 })
    console.error('[finance] POST falhou:', err)
    return Response.json({ error: 'não foi possível salvar' }, { status: 500 })
  }
}
