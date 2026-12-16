/**
 * A payment to the supplier shows in the bank right away, but in the debt only
 * when a later statement shows the balance dropping (supplier.ts infers
 * payments from the drop between two statements). In between, the bank is
 * already lower and the debt is not, so the box would look poorer by the
 * payment. This finds the bank payments no statement has caught up with yet;
 * core.ts takes them off the box's debt until one does.
 *
 * Box level on purpose: the bank does not say which store a payment was for,
 * and every store of a box has the same share, so the box total is right
 * whichever store's debt it lowers.
 *
 * The supplier sees a payment as it is made (the receipt goes to the payments
 * chat), so the first statement of a store after it shows it. A payment
 * stops counting when:
 *  - every store still getting statements (one in the last ACTIVE_DAYS) has
 *    had a statement after it: whatever it paid is in some statement by then;
 *  - or, before that, statements show it by amount: a statement whose window
 *    (from, at] contains the payment shows a payment of some size, which uses
 *    up the oldest bank payments in that window up to that size. So one
 *    store's statement showing $500 does not cancel $1,000 paid for another.
 *
 * A payment counts only once it is in the balance being counted (`counted`:
 * Relay once settled, since a pending debit is not in its current balance;
 * Revolut also while pending, since its balance already lacks it: a ,000
 * payment pending at Revolut on 16/12/2026 was out of the balance and still in
 * the debt) and at or before its account's balance reading. Pure, for tests.
 */

export interface BankSupplierPayment {
  id: string
  accountKey: string
  occurredAt: string
  /** Positive: what left the bank. */
  amountUsd: number
  status: string | null
  counterparty: string
  /** Already out of the balance being counted (leftSourceBalance). Missing: settled only. */
  counted?: boolean
}

export interface BoxStatements {
  /** The latest statement of each store of the box that gets statements. */
  latestAt: string[]
  /** Payments implied between consecutive statements of the box's stores (from, at]. */
  inferred: { from: string; at: string; amount: number }[]
}

export const SETTLED = /^(settled|completed|posted|booked)$/i
/** A bank payment is pending for at most this long. */
export const PAYMENT_DAYS = 10
/** A store with no statement for this long is not waited for. As long as a
 *  payment can count: a store the supplier bills every 2–3 days (Jason) is
 *  still being billed, and its orders keep accruing in the meantime. */
export const ACTIVE_DAYS = PAYMENT_DAYS

const round2 = (n: number) => Math.round(n * 100) / 100 || 0

export function pendingSupplierPayments(input: {
  payments: BankSupplierPayment[]
  /** Account key → when its balance was read (the payment must be in that balance). */
  readAt: Map<string, string>
  statements: BoxStatements
  now: Date
}): BankSupplierPayment[] {
  const now = input.now.getTime()
  const latest = input.statements.latestAt.map(a => Date.parse(a)).filter(Number.isFinite)
  // no store of the box has a statement: no debt is being counted, nothing to lower
  if (!latest.length) return []
  const active = latest.filter(a => a > now - ACTIVE_DAYS * 86_400_000)

  const counted = input.payments
    .map(p => ({ p, t: Date.parse(p.occurredAt), left: p.amountUsd }))
    .filter(({ p, t }) => {
      if (!Number.isFinite(t) || t < now - PAYMENT_DAYS * 86_400_000 || !(p.amountUsd > 0)) return false
      if (!(p.counted ?? (!!p.status && SETTLED.test(p.status)))) return false
      const read = input.readAt.get(p.accountKey)
      if (!read || t > Date.parse(read)) return false
      // every store still getting statements has had one since
      return !(active.length && active.every(a => a > t))
    })
    .sort((a, b) => a.t - b.t)

  // a statement showing a payment uses up the oldest bank payments in its window, up to that amount
  const shown = input.statements.inferred
    .map(i => ({ from: Date.parse(i.from), at: Date.parse(i.at), amount: i.amount }))
    .filter(i => Number.isFinite(i.from) && Number.isFinite(i.at) && i.amount > 0)
    .sort((a, b) => a.at - b.at)
  for (const s of shown) {
    let amount = s.amount
    for (const c of counted) {
      if (amount <= 0.005) break
      if (!(s.from < c.t && c.t <= s.at) || c.left <= 0.005) continue
      const take = Math.min(c.left, amount)
      c.left = round2(c.left - take)
      amount = round2(amount - take)
    }
  }
  return counted.filter(c => c.left > 0.005).map(c => ({ ...c.p, amountUsd: round2(c.left) }))
}
