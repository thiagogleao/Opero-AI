import crypto from 'crypto'
import { query } from './db'

/**
 * Partner phone links: /api/mobile/unlock?p=<token> opens /m with the stores
 * of ONE Opero account (tenants.user_id), for that account's business partner.
 *
 *  - The token is 32 random bytes, base64url (43 chars). It is created by
 *    scripts/partner_links.mjs, which writes the link once to a gitignored
 *    file; the table keeps only sha256(token) in hex.
 *  - Each link (one per person) is revoked on its own (revoked_at).
 *  - The phone keeps the raw token in the HttpOnly cookie opero_p. That cookie
 *    is NOT the owner's opero_m: nothing that checks the owner credential
 *    (proxy.ts, hasMobileSession, mobileAuthOk, getViewer) ever reads it.
 *
 * App code never logs or prints a token.
 */

export const PARTNER_COOKIE = 'opero_p'

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

/** A token as the script makes it: anything else is refused before the database. */
export function isPartnerTokenShape(token: string | null | undefined): token is string {
  return typeof token === 'string' && TOKEN_SHAPE.test(token)
}

/** What the table stores for a token. */
export function hashPartnerToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

export interface PartnerLink {
  id: number
  userId: string
  revoked: boolean
}

/** The link with this hash, or null. Throws when the database fails (callers fail closed). */
export async function lookupPartnerLink(tokenHash: string): Promise<PartnerLink | null> {
  const rows = await query<{ id: number; user_id: string; revoked: boolean }>(
    `SELECT id, user_id, (revoked_at IS NOT NULL) AS revoked
       FROM mobile_partner_links
      WHERE token_hash = $1`,
    [tokenHash])
  const r = rows[0]
  return r ? { id: Number(r.id), userId: r.user_id, revoked: !!r.revoked } : null
}

/** Stamp last_used_at (what `partner_links.mjs list` shows). Never throws. */
export async function touchPartnerLink(id: number): Promise<void> {
  try {
    await query(`UPDATE mobile_partner_links SET last_used_at = now() WHERE id = $1`, [id])
  } catch {
    // A read-only database or a missing table: the stamp is only informative.
  }
}
