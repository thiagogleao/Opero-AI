import { cache } from 'react'
import { query } from '../db'
import { FINANCE_TZ } from './core'
import { RETURN_PAIR_DAYS, type BankKeys, type ChargeRow, type ChargeRule, type FinanceCard } from './accountCharges'

/**
 * Server-only reads for the account charges (lib/finance/accountCharges.ts
 * decides; this file only loads). Every read is shared by the components of
 * one request (React cache).
 */

export interface OperoAccount {
  userId: string
  name: string
  position: number
}

export interface ChargeSetup {
  accounts: OperoAccount[]
  bankKeys: BankKeys
  cards: FinanceCard[]
  rules: ChargeRule[]
}

export interface ChargeRowsResult {
  rows: ChargeRow[]
  /** First day (FINANCE_TZ) with any row, per bank account_key: the bank history starts there. */
  coverageFrom: Record<string, string>
  /** Last good reading per bank account_key (the PC's push or the server's read): rows after it are not in yet. */
  bankRead: Record<string, BankRead>
}

export interface BankRead {
  /** ISO instant of the reading. */
  at: string
  /** Its day in FINANCE_TZ (YYYY-MM-DD). */
  day: string
  /** "dd/mm HH:MM" in FINANCE_TZ. */
  label: string
}

/** The returned credit of a debit in the window can land up to this many days after it. */
export const RETURN_LOOKAHEAD_DAYS = 10

/**
 * Rows this many days before the window are read too, only to pair returns: a
 * credit inside the window must cancel the debit that really came back (which
 * can be before `from`), not a later payment of the same amount. Twice the
 * pairing span, so the credits competing for those earlier debits are read
 * too. resolveAccountCharges never lists a row before `from`.
 */
export const RETURN_LOOKBACK_DAYS = 2 * RETURN_PAIR_DAYS

/** undefined_table: the migration that creates the tables has not run here yet. */
const missingTable = (e: unknown) => (e as { code?: string })?.code === '42P01'

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

/**
 * Accounts, bank keys, cards and rules. null when the tables do not exist yet
 * (the feature is simply off there); other errors are thrown.
 */
export const loadChargeSetup = cache(async (): Promise<ChargeSetup | null> => {
  try {
    const [accounts, keys, cards, rules] = await Promise.all([
      query<{ user_id: string; name: string; position: number }>(
        `SELECT user_id, name, position FROM opero_accounts ORDER BY position, name`),
      query<{ account_key: string; user_id: string }>(
        `SELECT account_key, user_id FROM account_bank_keys`),
      query<{ card_id: string; account_key: string; last4: string; nickname: string }>(
        `SELECT card_id, account_key, last4, nickname FROM finance_cards`),
      query<{
        id: number; key: string; action: string; user_id: string | null; ext_id: string | null; account_key: string | null
        card_id: string | null; match: string | null; amount_usd: string | number | null; occurred_on: string | null
        category: string | null; note: string
      }>(
        `SELECT id, key, action, user_id, ext_id, account_key, card_id, match, amount_usd::float8 AS amount_usd,
                occurred_on::text AS occurred_on, category, note
           FROM account_charge_rules ORDER BY id`),
    ])
    return {
      accounts: accounts.map(a => ({ userId: a.user_id, name: a.name, position: Number(a.position) || 0 })),
      bankKeys: Object.fromEntries(keys.map(k => [k.account_key, k.user_id])),
      cards: cards.map(c => ({ cardId: c.card_id, accountKey: c.account_key, last4: c.last4, nickname: c.nickname })),
      rules: rules
        .filter(r => r.action === 'include' || r.action === 'exclude')
        .map(r => ({
          id: Number(r.id), key: r.key, action: r.action as 'include' | 'exclude', userId: r.user_id,
          extId: r.ext_id, accountKey: r.account_key, cardId: r.card_id,
          match: r.match && r.match.trim() ? r.match.trim().toLowerCase() : null,
          amountUsd: num(r.amount_usd), occurredOn: r.occurred_on, category: r.category, note: r.note ?? '',
        })),
    }
  } catch (e) {
    if (missingTable(e)) return null
    throw e
  }
})

const loadRowsCached = cache(async (keysCsv: string, from: string, to: string): Promise<ChargeRowsResult> => {
  const keys = keysCsv ? keysCsv.split(',') : []
  if (!keys.length) return { rows: [], coverageFrom: {}, bankRead: {} }
  const [rows, coverage, reads] = await Promise.all([
    query<{
      source: string; ext_id: string; account_key: string; day: string; amount_usd: number | null; amount: number | null
      counterparty: string; description: string; status: string | null; raw_category: string | null
      kind: string | null; category: string | null; card_id: string | null; type: string | null
    }>(
      `SELECT source, ext_id, account_key, (occurred_at AT TIME ZONE $1)::date::text AS day,
              amount_usd::float8 AS amount_usd, amount::float8 AS amount, counterparty, description, status,
              raw_category, kind, category, raw->>'cardId' AS card_id, raw->>'type' AS type
         FROM finance_transactions
        WHERE account_key = ANY($2)
          AND (occurred_at AT TIME ZONE $1)::date BETWEEN ($3::date - ${RETURN_LOOKBACK_DAYS}) AND ($4::date + ${RETURN_LOOKAHEAD_DAYS})
        ORDER BY occurred_at, id`,
      [FINANCE_TZ, keys, from, to]),
    query<{ account_key: string; first_day: string }>(
      `SELECT account_key, min((occurred_at AT TIME ZONE $1)::date)::text AS first_day
         FROM finance_transactions
        WHERE account_key = ANY($2)
        GROUP BY account_key`,
      [FINANCE_TZ, keys]),
    query<{ key: string; at: string | Date; day: string; label: string }>(
      `SELECT l.key, max(r.read_at) AS at,
              to_char(max(r.read_at) AT TIME ZONE $1, 'YYYY-MM-DD') AS day,
              to_char(max(r.read_at) AT TIME ZONE $1, 'DD/MM HH24:MI') AS label
         FROM finance_readings r JOIN finance_lines l ON l.id = r.line_id
        WHERE l.key = ANY($2) AND r.error IS NULL
        GROUP BY l.key`,
      [FINANCE_TZ, keys]),
  ])
  return {
    rows: rows.map(r => ({
      source: r.source, extId: r.ext_id, accountKey: r.account_key, day: r.day,
      amountUsd: num(r.amount_usd), amount: num(r.amount),
      counterparty: r.counterparty ?? '', description: r.description ?? '', status: r.status,
      rawCategory: r.raw_category, kind: r.kind, category: r.category, cardId: r.card_id, type: r.type,
    })),
    coverageFrom: Object.fromEntries(coverage.map(c => [c.account_key, c.first_day])),
    bankRead: Object.fromEntries(reads.map(b => [b.key, { at: new Date(b.at).toISOString(), day: b.day, label: b.label }])),
  }
})

/**
 * Bank rows of these account_keys from `from` − RETURN_LOOKBACK_DAYS to `to` +
 * RETURN_LOOKAHEAD_DAYS (days in FINANCE_TZ; the extra days only serve to pair
 * returned debits), where each key's history starts, and when each was last read.
 */
export function loadChargeRows(keys: string[], from: string, to: string): Promise<ChargeRowsResult> {
  return loadRowsCached([...new Set(keys)].sort().join(','), from, to)
}
