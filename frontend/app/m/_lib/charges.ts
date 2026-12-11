/**
 * "Resultado da conta" on the phone: the answer of GET /api/mobile/charges and
 * the words the card and its sheet say. Pure and client-safe (types only from
 * the server modules), so the route, the hook and the tests share it.
 *
 * Money is shown whole: /m is the owner's surface, never a partner split.
 */

import type { DateRange } from '@/lib/engine/dates'
import type { MobileRequestEcho } from '@/lib/views/mobile'
import type {
  AccountCashAccount, AccountCashTotal, AccountCashView, ChargeItem, CheckItem,
} from '@/lib/views/accountCash'
import { formatMoney, plural } from '@/lib/format'

export type { AccountCashAccount, AccountCashTotal, AccountCashView, ChargeItem, CheckItem }

export interface MobileChargesResponse {
  /** The selection answered (the phone drops an answer to another one). */
  request: MobileRequestEcho
  generatedAt: string
  /** The days priced: the detail tabs' window (one store on its own clock). */
  range: DateRange
  rangeLabel: string
  /** Null: no Opero account in the selection, an archived store (consultation
   *  only), or the charge tables are not set up yet. The card is not shown. */
  view: AccountCashView | null
}

/** "Resultado da conta Hibikura" for one account, "Resultado das contas" for several. */
export function accountCashLabel(view: AccountCashView): string {
  return view.accounts.length === 1 ? `Resultado da conta ${view.accounts[0].name}` : 'Resultado das contas'
}

/** The headline figures: the account's own on one account, the total on several. */
export function accountCashFigures(view: AccountCashView): AccountCashTotal {
  return view.accounts.length === 1 ? view.accounts[0] : view.total
}

/** "lucro $A − reembolsos e chargebacks $B − cobranças da conta $C (N) = $R". */
export function formulaLine(t: Pick<AccountCashTotal, 'operatingProfit' | 'adjustments' | 'charges' | 'chargeCount' | 'result'>): string {
  return `lucro ${formatMoney(t.operatingProfit)} − reembolsos e chargebacks ${formatMoney(t.adjustments)}`
    + ` − cobranças da conta ${formatMoney(t.charges)} (${t.chargeCount}) = ${formatMoney(t.result)}`
}

/** "2 a conferir ($649,60)", or null when nothing needs a look. */
export function checksLabel(t: Pick<AccountCashTotal, 'checkCount' | 'checkTotal'>): string | null {
  return t.checkCount > 0 ? `${t.checkCount} a conferir (${formatMoney(t.checkTotal)})` : null
}

/** The stores whose profit is summed, for one account: "Hibikura + Dumpling Squishy". */
export function storesLine(a: Pick<AccountCashAccount, 'stores'>): string {
  return a.stores.map(s => s.name).join(' + ')
}

/** The notes of the card, deduplicated: excluded stores and late bank history. */
export function accountNotes(view: AccountCashView): string[] {
  const notes = view.accounts.flatMap(a => [
    ...a.excluded.map(name => `${name} fora (sem custos)`),
    ...(a.coverageNote ? [view.accounts.length > 1 ? `${a.name}: ${a.coverageNote}` : a.coverageNote] : []),
  ])
  return [...new Set(notes)]
}

/** "Software e assinaturas · Relay · checking · cartão 0001". */
export function chargeMeta(item: Pick<ChargeItem, 'category' | 'bankLabel' | 'cardLast4'>): string {
  return [item.category, item.bankLabel, item.cardLast4 ? `cartão ${item.cardLast4}` : null].filter(Boolean).join(' · ')
}

/** "3 cobranças" / "1 cobrança". */
export const chargesCount = (n: number) => plural(n, 'cobrança', 'cobranças')
