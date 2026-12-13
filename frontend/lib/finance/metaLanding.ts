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

const sameAmount = (c: MetaBilled, d: AdDebit) => c.currency.toUpperCase() === 'USD'
  ? Math.abs(Math.round(c.amountUsd * 100) - Math.round(d.amountUsd * 100)) === 0
  : Math.abs(c.amountUsd - d.amountUsd) <= c.amountUsd * FX_TOLERANCE

/** Per meta line, the charges no bank debit accounts for yet. Pure, for tests. */
export function metaNotLanded(input: {
  charges: MetaBilled[]; debits: AdDebit[]; banks: { key: string; at: string }[]; since: string
}): Map<number, UnlandedCharge[]> {
  const readAt = new Map(input.banks.map(b => [b.key, Date.parse(b.at)]))
  const sinceMs = Date.parse(input.since)
  const used = new Set<number>()
  const out = new Map<number, UnlandedCharge[]>()
  const charges = input.charges.filter(c => c.amountUsd > 0 && Date.parse(c.at) > sinceMs)
    .sort((a, b) => a.at.localeCompare(b.at))
  for (const c of charges) {
    const at = Date.parse(c.at)
    let best = -1
    let bestGap = Infinity
    input.debits.forEach((d, i) => {
      if (used.has(i) || !d.counted || !sameAmount(c, d)) return
      const t = Date.parse(d.occurredAt)
      const bankAt = readAt.get(d.accountKey)
      if (bankAt === undefined || !Number.isFinite(bankAt) || t > bankAt) return
      if (t < at - EARLY_MS || t > at + MAX_DAYS * DAY) return
      const gap = Math.abs(t - at)
      if (gap < bestGap) { best = i; bestGap = gap }
    })
    if (best >= 0) { used.add(best); continue }
    out.set(c.lineId, [...(out.get(c.lineId) ?? []), { id: c.id, at: c.at, amountUsd: round2(c.amountUsd) }])
  }
  return out
}
