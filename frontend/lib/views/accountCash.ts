import { cache } from 'react'
import { computePnL, sumPnL, type PnLLines } from '../engine/pnl'
import type { DateRange } from '../engine/dates'
import { listStores, type StoreRef, type Viewer } from '../access'
import {
  emptyAccountCharges, resolveAccountCharges, summarize,
  type AccountCharges, type ChargeItem, type CheckItem, type Decision, type OutGroup,
} from '../finance/accountCharges'
import { loadChargeRows, loadChargeSetup, type BankRead, type OperoAccount } from '../finance/accountChargesData'
import { judgedStores } from './verdict'
import type { PageContext } from './page'

/**
 * "Resultado da conta": what an Opero account (a login, tenants.user_id) made
 * in a window once the bank charges the engine never sees are paid.
 *
 *   result(account) = Σ cashResult(judged stores of the account) − charges(account)
 *
 * cashResult is the engine's own (operatingProfit − refunds/chargebacks), from
 * computePnL + sumPnL over the stores judgedStores() keeps; nothing here
 * recomputes profit. The headline lucro (operatingProfit) does not change.
 * Charges belong to the whole account, never to a store: a single-store
 * screen shows its account's figure and names the account's stores.
 *
 * Values are whole (not halved): screens apply ctx.part for ?parte=50.
 * Never feed this into the Finanças bridge: the bridge starts from netProfit
 * and subtracts bank expenses itself.
 */

/** Until the owner decides, partners (Clerk logins) do not see their account's bank rows. */
export const ACCOUNT_CHARGES_PARTNER_VISIBLE = false

export type { AccountCharges, ChargeItem, CheckItem, OutGroup } from '../finance/accountCharges'

export interface AccountCashStore { id: string; name: string }

export interface AccountCashAccount {
  userId: string
  name: string
  /** Stores of the account whose profit is summed (judged). */
  stores: AccountCashStore[]
  /** Stores left out of the sum (no cost settings), by name: "Glooty fora (sem custos)". */
  excluded: string[]
  operatingProfit: number
  /** Refunds + chargebacks + chargeback fees (positive). */
  adjustments: number
  /** operatingProfit − adjustments, from the engine. */
  cashResult: number
  /** Σ of the account's charges (positive). */
  charges: number
  chargeCount: number
  /** Rows that need a look: not in charges, not in result. */
  checkCount: number
  checkTotal: number
  /** cashResult − charges. */
  result: number
  /** First day the bank history of the account's keys covers (the latest key start); null = no bank. */
  coverageFrom: string | null
  /**
   * What the bank does not cover, or null: "sem banco lido" (the account has
   * no bank, so its charges are unknown, not $0), "banco lido desde dd/mm"
   * (the window starts before the history), "banco lido até dd/mm HH:MM" (no
   * reading for over BANK_STALE_HOURS while the window reaches that day);
   * the last two joined by " · ".
   */
  coverageNote: string | null
  items: ChargeItem[]
  checks: CheckItem[]
  out: OutGroup[]
}

export interface AccountCashTotal {
  operatingProfit: number
  adjustments: number
  cashResult: number
  charges: number
  chargeCount: number
  checkCount: number
  checkTotal: number
  result: number
}

export interface AccountCashView {
  range: DateRange
  /** In the owner's order (opero_accounts.position). */
  accounts: AccountCashAccount[]
  total: AccountCashTotal
}

/** What the pure assembly needs from the engine about one store. */
export interface AccountCashStorePnL {
  id: string
  name: string
  userId: string | null
  configured: boolean
  totals: PnLLines
}

export interface AssembleAccountCashInput {
  range: DateRange
  /** The accounts to show, in any order. */
  userIds: string[]
  accounts: OperoAccount[]
  /** account_key → user_id. */
  bankKeys: Record<string, string>
  /** Every non-archived store of those accounts, with its P&L for the window. */
  stores: AccountCashStorePnL[]
  decisions: Decision[]
  /** First day per bank account_key. */
  coverageFrom: Record<string, string>
  /** Last good reading per bank account_key; with `now`, an old one is named. */
  bankRead?: Record<string, BankRead>
  now?: Date
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** A bank not read for this long is named on the figure ("banco lido até …"). */
export const BANK_STALE_HOURS = 24

/** No bank account_key belongs to the account: its charges are unknown, not $0. */
export const NO_BANK_NOTE = 'sem banco lido'

/** "banco lido desde 01/12" when the window starts before the bank history. */
export function coverageNote(range: DateRange, coverageFrom: string | null): string | null {
  if (!coverageFrom || range.from >= coverageFrom) return null
  const [, m, d] = coverageFrom.split('-')
  return `banco lido desde ${d}/${m}`
}

/**
 * "banco lido até 10/12 14:22" when the oldest last reading of the account's
 * banks is over BANK_STALE_HOURS old and the window reaches its day: the rows
 * after it have not arrived (the owner's PC pushes Relay and Revolut).
 */
export function staleNote(range: DateRange, reads: BankRead[], now: Date | undefined): string | null {
  if (!now || !reads.length) return null
  const oldest = [...reads].sort((a, b) => a.at.localeCompare(b.at))[0]
  if (range.to < oldest.day) return null
  if (now.getTime() - Date.parse(oldest.at) <= BANK_STALE_HOURS * 3_600_000) return null
  return `banco lido até ${oldest.label}`
}

/** The pure part: per-account profit (judged stores), charges and result. */
export function assembleAccountCash(input: AssembleAccountCashInput): AccountCashView {
  const charges = summarize(input.decisions)
  const pos = new Map(input.accounts.map(a => [a.userId, a]))
  const userIds = [...new Set(input.userIds)].sort((a, b) => {
    const pa = pos.get(a), pb = pos.get(b)
    if (pa && pb) return pa.position - pb.position || pa.name.localeCompare(pb.name)
    if (pa) return -1
    if (pb) return 1
    return a.localeCompare(b)
  })

  const accounts: AccountCashAccount[] = userIds.map(userId => {
    const own = input.stores.filter(s => s.userId === userId)
    const { judged, excluded } = judgedStores(own)
    const pnl = sumPnL(judged.map(s => s.totals))
    const ch: AccountCharges = charges.get(userId) ?? emptyAccountCharges(userId)
    const keys = Object.entries(input.bankKeys).filter(([, u]) => u === userId).map(([k]) => k)
    const starts = keys.map(k => input.coverageFrom[k]).filter((d): d is string => !!d)
    // the account is read in full only from the day its last-starting bank begins
    const coverageFrom = starts.length ? starts.sort()[starts.length - 1] : null
    const reads = keys.map(k => input.bankRead?.[k]).filter((b): b is BankRead => !!b)
    const notes = keys.length
      ? [coverageNote(input.range, coverageFrom), staleNote(input.range, reads, input.now)].filter((n): n is string => !!n)
      : [NO_BANK_NOTE]
    const name = pos.get(userId)?.name ?? (own[0]?.name ? `Conta de ${own[0].name}` : 'Conta')
    return {
      userId,
      name,
      stores: judged.map(s => ({ id: s.id, name: s.name })),
      excluded: excluded.map(s => s.name),
      operatingProfit: round2(pnl.operatingProfit),
      adjustments: round2(pnl.adjustments),
      cashResult: round2(pnl.cashResult),
      charges: ch.total,
      chargeCount: ch.count,
      checkCount: ch.checks.count,
      checkTotal: ch.checks.total,
      result: round2(pnl.cashResult - ch.total),
      coverageFrom,
      coverageNote: notes.length ? notes.join(' · ') : null,
      items: ch.items,
      checks: ch.checks.rows,
      out: ch.out,
    }
  })

  const sum = (f: (a: AccountCashAccount) => number) => round2(accounts.reduce((s, a) => s + f(a), 0))
  return {
    range: input.range,
    accounts,
    total: {
      operatingProfit: sum(a => a.operatingProfit),
      adjustments: sum(a => a.adjustments),
      cashResult: sum(a => a.cashResult),
      charges: sum(a => a.charges),
      chargeCount: accounts.reduce((s, a) => s + a.chargeCount, 0),
      checkCount: accounts.reduce((s, a) => s + a.checkCount, 0),
      checkTotal: sum(a => a.checkTotal),
      result: sum(a => a.result),
    },
  }
}

/**
 * The account result of the selected stores' accounts over `range` (dates read
 * in each store's own timezone, like portfolio; bank days in FINANCE_TZ).
 *
 * - selected: ctx.selected (one store, or Todas). Every account they belong to
 *   is shown whole, its other stores priced too.
 * - null for a partner while ACCOUNT_CHARGES_PARTNER_VISIBLE is false, when no
 *   live selected store has a seeded account (an archived store alone gets
 *   null, like /m), or when the tables are not migrated or not seeded yet.
 */
export async function loadAccountCash(
  viewer: Viewer, selected: Pick<StoreRef, 'id' | 'userId'>[], range: DateRange, now: Date,
): Promise<AccountCashView | null> {
  if (viewer.kind === 'partner' && !ACCOUNT_CHARGES_PARTNER_VISIBLE) return null
  if (!selected.some(s => s.userId)) return null

  // Not migrated, or migrated but not seeded yet (start.sh runs migrate.js on
  // every boot, so the tables exist empty before the owner applies the seed):
  // the feature is off, not "$0 of charges".
  const setup = await loadChargeSetup()
  if (!setup || !setup.accounts.length) return null
  const seeded = new Set(setup.accounts.map(a => a.userId))

  // Only live stores lead to an account: an archived store shown alone gets
  // nothing (its account's sum is of other stores), as on /m.
  const all = await listStores(viewer)
  const live = new Set(all.map(s => s.id))
  let userIds = [...new Set(selected.filter(s => live.has(s.id)).map(s => s.userId).filter((u): u is string => !!u && seeded.has(u)))]
  // a partner only ever reaches their own account
  if (viewer.kind === 'partner') userIds = userIds.filter(u => u === viewer.userId)
  if (!userIds.length) return null

  const accountStores = all.filter(s => s.userId && userIds.includes(s.userId))
  const pnl = await computePnL(accountStores.map(s => s.id), range, {}, now)

  // Rows of every owned key, plus keys an include rule routes from (LINE paid
  // from another account's bank), so routing works whichever account is shown.
  const keys = [...new Set([
    ...Object.keys(setup.bankKeys),
    ...setup.rules.filter(r => r.action === 'include' && r.accountKey).map(r => r.accountKey as string),
  ])]
  const { rows, coverageFrom, bankRead } = await loadChargeRows(keys, range.from, range.to)
  const decisions = resolveAccountCharges(rows, setup.rules, setup.bankKeys, setup.cards, range)
    .filter(d => d.userId !== null && userIds.includes(d.userId))

  return assembleAccountCash({
    range,
    userIds,
    accounts: setup.accounts,
    bankKeys: setup.bankKeys,
    stores: accountStores.flatMap(s => {
      const p = pnl.get(s.id)
      return p ? [{ id: s.id, name: s.name, userId: s.userId, configured: p.configured, totals: p.totals }] : []
    }),
    decisions,
    coverageFrom,
    bankRead,
    now,
  })
}

/**
 * Whether the account figure can show at all (tables migrated and seeded with
 * at least one account): pages check it before streaming the strip, so no
 * skeleton appears and then vanishes. A failed read answers true and lets the
 * strip's own boundary show the error.
 */
export const accountCashReady = cache(async (): Promise<boolean> => {
  try {
    const setup = await loadChargeSetup()
    return !!setup && setup.accounts.length > 0
  } catch {
    return true
  }
})

/**
 * The page's account result, shared by every component of one request (the
 * strip under the band and the /cobrancas list read the same value).
 */
export const loadAccountCashForPage = cache((ctx: Pick<PageContext, 'viewer' | 'selected' | 'range' | 'now'>) =>
  loadAccountCash(ctx.viewer, ctx.selected, ctx.range, ctx.now))
