/**
 * Payouts that Shopify already marks PAID but that have not reached the bank.
 *
 * Shopify drops a payout from "a cair" the moment it is PAID, but the bank
 * shows the deposit hours or a day later (Relay ~09:00 UTC the next morning,
 * Revolut ~05:00 UTC). Until the deposit shows in the bank's movements, the
 * money is in neither place, so it is counted here.
 *
 * A payout has landed when a Shopify deposit of the same amount (Revolut keeps
 * up to $0.50 of fee) shows in any bank account of the same box on or after the
 * day before the payout date. Every deposit present was pushed together with
 * (or before) that account's latest balance, so it is already in the balance.
 *
 * Safe only when the bank pushes say how far back their movements go
 * (`txFrom`): a deposit older than that window is invisible, so only payouts
 * dated after the window start are judged. A box whose bank reading lacks the
 * window counts nothing extra and says so. A payout still unmatched after
 * MAX_DAYS stops counting.
 *
 * Two guards against counting money twice:
 *  - a deposit only proves a landing if it happened before its account's
 *    balance reading (a deposit pushed after a failed or older balance read is
 *    not in that balance yet);
 *  - deposits land within a day, so a payout PAID 2+ days before the oldest
 *    bank reading that still has no deposit means the movements are
 *    incomplete: then nothing is added and the box says so.
 */

export const MAX_DAYS = 7
const round2 = (n: number) => Math.round(n * 100) / 100
/** Revolut takes $0.20 from each Shopify deposit; allow a little more. */
const FEE_TOLERANCE = 0.5

export interface BankReading { key: string; at: string; txFrom: string | null }
export interface Deposit { accountKey: string; occurredAt: string; amountUsd: number; text: string }
export interface StorePayouts { lineId: number; payouts: { id: string; status: string; date: string; amount: number }[] }
export interface PaidPayout { id: string; date: string; amount: number }
export interface LandingResult { perLine: Map<number, PaidPayout[]>; note: string | null }

const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export function paidNotLanded(input: { banks: BankReading[]; stores: StorePayouts[]; deposits: Deposit[]; today: string }): LandingResult {
  const perLine = new Map<number, PaidPayout[]>()
  if (!input.banks.length || !input.stores.length) return { perLine, note: null }
  if (input.banks.some(b => !b.txFrom || !/^\d{4}-\d{2}-\d{2}/.test(b.txFrom))) {
    return { perLine, note: 'payouts já pagos ainda não conferidos com o banco: a leitura do banco não disse até quando vão os movimentos' }
  }
  // the window every account of the box covers
  const covered = input.banks.map(b => b.txFrom!.slice(0, 10)).sort().at(-1)!
  const from = [addDays(covered, 1), addDays(input.today, -MAX_DAYS)].sort().at(-1)!
  // older payouts claim their own deposits first, so one cannot be taken for a newer one
  const consumersFrom = addDays(from, -3)

  // payout dates are store-local (Hibikura is in Tokyo, a day ahead of São Paulo in the evening): no upper bound
  const paid = input.stores.flatMap(s => s.payouts
    .filter(p => p.status === 'PAID' && Number.isFinite(p.amount) && p.amount > 0 && p.date >= consumersFrom)
    .map(p => ({ ...p, lineId: s.lineId })))
    .sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount)
  const readAt = new Map(input.banks.map(b => [b.key, b.at]))
  const deposits = input.deposits
    .filter(d => d.amountUsd > 0 && /shopify/i.test(d.text) && !!readAt.get(d.accountKey) && d.occurredAt <= readAt.get(d.accountKey)!)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  const used = new Set<number>()

  // exact amounts first (Relay pays to the cent), then the fee-short ones (Revolut): otherwise a
  // $57.53 payout could take a $57.38 deposit that is another store's, in another account of the box
  const landed = new Set<number>()
  const pass = (fits: (diff: number) => boolean) => paid.forEach((p, k) => {
    if (landed.has(k)) return
    const earliest = addDays(p.date, -1)
    const i = deposits.findIndex((d, j) => !used.has(j) && d.occurredAt.slice(0, 10) >= earliest && fits(round2(p.amount - d.amountUsd)))
    if (i >= 0) { used.add(i); landed.add(k) }
  })
  pass(diff => Math.abs(diff) <= 0.01)
  pass(diff => diff > 0 && diff <= FEE_TOLERANCE)

  const oldestRead = input.banks.map(b => b.at.slice(0, 10)).sort()[0]
  const surelyLanded = addDays(oldestRead, -2)
  const missing: typeof paid = []
  for (const [k, p] of paid.entries()) {
    if (landed.has(k) || p.date < from) continue
    if (p.date <= surelyLanded) {
      return { perLine: new Map(), note: `movimentos do banco incompletos (payout de ${p.date.slice(8, 10)}/${p.date.slice(5, 7)} sem depósito): payouts já pagos não somados` }
    }
    missing.push(p)
  }
  for (const p of missing) {
    const list = perLine.get(p.lineId) ?? []
    list.push({ id: p.id, date: p.date, amount: p.amount })
    perLine.set(p.lineId, list)
  }
  return { perLine, note: null }
}
