/**
 * Meta charges that have not left the bank yet.
 *
 * The meta line is what Meta has yet to bill. When Meta bills a card, that
 * amount drops at once, but the bank balance only shows it later: a Relay card
 * hold stays out of the balance that is counted (the larger of current and
 * available) until it settles, and a charge after the PC's last push is in no
 * reading at all. Until then the money is in neither line and the total jumps
 * up by the charge. So a recent charge that no bank debit accounts for yet is
 * kept on the meta line (`unlanded`).
 *
 * A charge has left the bank when a Facebook debit of the same amount (USD to
 * the cent; another currency within FX_TOLERANCE, since the card converts it)
 * shows in a bank of the same box, already counted in that bank's balance
 * (`counted`: Relay once settled, Revolut also while pending), dated from just
 * before the charge (EARLY_MS, for clock differences: a bank cannot take a
 * charge before Meta makes it) to MAX_DAYS after, and before that bank's
 * balance reading (a debit pushed after a failed or older reading is not in it
 * yet). Each debit proves one charge, the closest in time first.
 *
 * The bank does not say which ad account a debit paid, so a debit of another
 * account of the same amount can still prove a charge that has not landed;
 * then that charge counts as before this check (the total high until it
 * settles), never twice.
 *
 * Only charges after `since` are judged: MAX_DAYS back, or further back to the
 * oldest bank reading when the PC has not pushed for longer, but never past
 * MAX_LOOKBACK_DAYS (a bank stopped for weeks must not keep old charges).
 */

export const MAX_DAYS = 4
export const MAX_LOOKBACK_DAYS = 10
export const FX_TOLERANCE = 0.04
const EARLY_MS = 10 * 60_000
const DAY = 86_400_000
const round2 = (n: number) => Math.round(n * 100) / 100

export interface MetaBilled { lineId: number; id: string; at: string; currency: string; amountUsd: number }
export interface AdDebit { accountKey: string; occurredAt: string; amountUsd: number; counted: boolean }
export interface UnlandedCharge { id: string; at: string; amountUsd: number }

/** From when charges are judged. Pure, for tests. */
export function landingSince(banks: { at: string }[], now: Date): string {
  const floor = now.getTime() - MAX_DAYS * DAY
  const limit = now.getTime() - MAX_LOOKBACK_DAYS * DAY
  const oldest = Math.min(...banks.map(b => Date.parse(b.at)).filter(Number.isFinite))
  return new Date(Number.isFinite(oldest) ? Math.max(limit, Math.min(floor, oldest)) : floor).toISOString()
}

const sameAmount = (c: { currency: string; amountUsd: number }, d: AdDebit) => c.currency.toUpperCase() === 'USD'
  ? Math.abs(Math.round(c.amountUsd * 100) - Math.round(d.amountUsd * 100)) === 0
  : Math.abs(c.amountUsd - d.amountUsd) <= c.amountUsd * FX_TOLERANCE

/**
 * Pairs each charge (oldest first) with the counted debit that paid it, the
 * closest in time. `used` carries the debits already paired elsewhere in the
 * same load, so one debit never proves two charges; the pairs made here are
 * added to it. Returns the ids of the charges a debit paid.
 */
function pairCharges(
  charges: { id: string; at: string; currency: string; amountUsd: number }[],
  debits: AdDebit[], banks: { key: string; at: string }[], used: Set<AdDebit>,
): Set<string> {
  const readAt = new Map(banks.map(b => [b.key, Date.parse(b.at)]))
  const paid = new Set<string>()
  for (const c of [...charges].sort((a, b) => a.at.localeCompare(b.at))) {
    const at = Date.parse(c.at)
    let best: AdDebit | null = null
    let bestGap = Infinity
    for (const d of debits) {
      if (used.has(d) || !d.counted || !sameAmount(c, d)) continue
      const t = Date.parse(d.occurredAt)
      const bankAt = readAt.get(d.accountKey)
      if (bankAt === undefined || !Number.isFinite(bankAt) || t > bankAt) continue
      if (t < at - EARLY_MS || t > at + MAX_DAYS * DAY) continue
      const gap = Math.abs(t - at)
      if (gap < bestGap) { best = d; bestGap = gap }
    }
    if (best) { used.add(best); paid.add(c.id) }
  }
  return paid
}

/** Per meta line, the charges no bank debit accounts for yet. Pure, for tests. */
export function metaNotLanded(input: {
  charges: MetaBilled[]; debits: AdDebit[]; banks: { key: string; at: string }[]; since: string; used?: Set<AdDebit>
}): Map<number, UnlandedCharge[]> {
  const sinceMs = Date.parse(input.since)
  const charges = input.charges.filter(c => c.amountUsd > 0 && Date.parse(c.at) > sinceMs)
  const paid = pairCharges(charges, input.debits, input.banks, input.used ?? new Set())
  const out = new Map<number, UnlandedCharge[]>()
  for (const c of [...charges].sort((a, b) => a.at.localeCompare(b.at))) {
    if (paid.has(c.id)) continue
    out.set(c.lineId, [...(out.get(c.lineId) ?? []), { id: c.id, at: c.at, amountUsd: round2(c.amountUsd) }])
  }
  return out
}

/**
 * Which of a store's Meta charges a bank we read already paid: the store's ad
 * account was charged on a card of a PC-pushed bank instead of the card the
 * caller assumes (MOKOO's Balance card), so that bank's balance already holds
 * it. Same pairing as metaNotLanded. Pure, for tests.
 */
export function metaPaidByBanks(input: {
  charges: { id: string; at: string; amountUsd: number }[]; debits: AdDebit[]; banks: { key: string; at: string }[]; used?: Set<AdDebit>
}): Set<string> {
  return pairCharges(input.charges.filter(c => c.amountUsd > 0).map(c => ({ ...c, currency: 'USD' })), input.debits, input.banks, input.used ?? new Set())
}
