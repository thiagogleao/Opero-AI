/**
 * Partner phone links (lib/partnerLinks, lib/mobileViewer, /api/mobile/unlock?p=):
 * the token is kept only as its hash, the cookie resolves to the link's
 * account, a revoked link is refused, the owner wins, and the partner cookie
 * never passes any owner check (proxy, hasMobileSession, mobileAuthOk,
 * getViewer). No database: every query is answered here.
 */
import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const OWNER_TOKEN = 'owner-token-for-tests-'.padEnd(48, 'z')
process.env.MOBILE_ACCESS_TOKEN = OWNER_TOKEN
delete process.env.NEXT_PUBLIC_APP_URL

const ctl = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  /** token_hash → link row; anything else is "not on file". */
  links: new Map<string, { id: number; user_id: string; revoked: boolean }>(),
  dbDown: false,
  sql: [] as { sql: string; params: unknown[] }[],
  clerkUserId: null as string | null,
}))

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (ctl.jar.has(name) ? { name, value: ctl.jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}))
vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: ctl.clerkUserId }) }))
vi.mock('@/lib/db', () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    ctl.sql.push({ sql, params })
    if (ctl.dbDown) throw new Error('connection refused')
    if (/FROM mobile_partner_links/.test(sql)) {
      const r = ctl.links.get(String(params[0]))
      return r ? [r] : []
    }
    if (/UPDATE mobile_partner_links/.test(sql)) return []
    if (/FROM opero_accounts/.test(sql)) return params[0] === 'user_fake_a' ? [{ name: 'Conta A' }] : []
    return []
  }),
}))

const { hashPartnerToken, isPartnerTokenShape, PARTNER_COOKIE } = await import('../partnerLinks')
const { mobileViewer, partnerViewerOf, forgetPartnerLinkCache, partnerAccountName, viewerKey } = await import('../mobileViewer')
const { hasMobileSession, mobileAuthOk, isValidSessionValue, makeSessionCookie, MOBILE_COOKIE } = await import('../mobileAuth')
const { getViewer } = await import('../access')
const unlock = await import('../../app/api/mobile/unlock/route')
const { NextRequest } = await import('next/server')

const newToken = () => crypto.randomBytes(32).toString('base64url')
const TOKEN = newToken()
const REVOKED = newToken()

function fileLinks() {
  ctl.links.clear()
  ctl.links.set(hashPartnerToken(TOKEN), { id: 7, user_id: 'user_fake_a', revoked: false })
  ctl.links.set(hashPartnerToken(REVOKED), { id: 8, user_id: 'user_fake_a', revoked: true })
}

beforeEach(() => {
  ctl.jar.clear()
  ctl.sql.length = 0
  ctl.dbDown = false
  ctl.clerkUserId = null
  fileLinks()
  forgetPartnerLinkCache()
})

const linkReads = () => ctl.sql.filter(q => /FROM mobile_partner_links/.test(q.sql)).length

describe('partner token', () => {
  it('is 43 base64url chars and is stored as its sha256 hex', () => {
    expect(isPartnerTokenShape(TOKEN)).toBe(true)
    expect(TOKEN).toHaveLength(43)
    expect(hashPartnerToken(TOKEN)).toBe(crypto.createHash('sha256').update(TOKEN).digest('hex'))
    expect(hashPartnerToken(TOKEN)).not.toContain(TOKEN)
    for (const bad of [null, undefined, '', 'short', `${TOKEN}x`, TOKEN.replace(/.$/, '='), OWNER_TOKEN]) {
      expect(isPartnerTokenShape(bad)).toBe(false)
    }
  })
})

describe('partnerViewerOf / mobileViewer', () => {
  it('a link on file resolves to its account; the query carries the hash, never the token', async () => {
    expect(await partnerViewerOf(TOKEN)).toEqual({ kind: 'partner', userId: 'user_fake_a', linkId: 7 })
    const read = ctl.sql.find(q => /FROM mobile_partner_links/.test(q.sql))!
    expect(read.params).toEqual([hashPartnerToken(TOKEN)])
    expect(JSON.stringify(ctl.sql)).not.toContain(TOKEN)
  })

  it('a revoked link, an unknown token and a malformed one are nobody', async () => {
    expect(await partnerViewerOf(REVOKED)).toBeNull()
    expect(await partnerViewerOf(newToken())).toBeNull()
    const before = linkReads()
    expect(await partnerViewerOf('not-a-token')).toBeNull()
    expect(linkReads()).toBe(before) // refused before the database
  })

  it('fails closed on a database error, and does not cache the failure', async () => {
    ctl.dbDown = true
    expect(await partnerViewerOf(TOKEN)).toBeNull()
    ctl.dbDown = false
    expect(await partnerViewerOf(TOKEN)).toEqual({ kind: 'partner', userId: 'user_fake_a', linkId: 7 })
  })

  it('caches a link for at most a minute: a revocation takes effect within it', async () => {
    const t0 = 1_000_000
    expect(await partnerViewerOf(TOKEN, t0)).not.toBeNull()
    ctl.links.set(hashPartnerToken(TOKEN), { id: 7, user_id: 'user_fake_a', revoked: true })
    expect(await partnerViewerOf(TOKEN, t0 + 30_000)).not.toBeNull()
    expect(await partnerViewerOf(TOKEN, t0 + 60_000)).toBeNull()
  })

  it('reads the opero_p cookie; nothing at all is nobody', async () => {
    expect(await mobileViewer()).toBeNull()
    expect(await mobileViewer(new Request('http://x/api/mobile'))).toBeNull()
    ctl.jar.set(PARTNER_COOKIE, TOKEN)
    expect(await mobileViewer()).toEqual({ kind: 'partner', userId: 'user_fake_a', linkId: 7 })
    expect(await mobileViewer(new Request('http://x/api/mobile'))).toEqual({ kind: 'partner', userId: 'user_fake_a', linkId: 7 })
  })

  it('the owner wins: owner cookie or owner header, with a partner cookie beside it', async () => {
    ctl.jar.set(PARTNER_COOKIE, TOKEN)
    ctl.jar.set(MOBILE_COOKIE, makeSessionCookie()!)
    expect(await mobileViewer()).toEqual({ kind: 'owner' })
    ctl.jar.delete(MOBILE_COOKIE)
    const req = new Request('http://x/api/mobile', { headers: { 'x-mobile-token': OWNER_TOKEN } })
    expect(await mobileViewer(req)).toEqual({ kind: 'owner' })
  })

  it('the partner token in the owner header is nobody', async () => {
    const req = new Request('http://x/api/mobile', { headers: { 'x-mobile-token': TOKEN } })
    expect(await mobileViewer(req)).toBeNull()
  })

  it('names the account, and falls back to "Sua conta"', async () => {
    expect(await partnerAccountName('user_fake_a')).toBe('Conta A')
    expect(await partnerAccountName('user_fake_b')).toBe('Sua conta')
    ctl.dbDown = true
    expect(await partnerAccountName('user_fake_a')).toBe('Sua conta')
  })

  it('keys viewers apart', () => {
    expect(viewerKey({ kind: 'owner' })).toBe('owner')
    expect(viewerKey({ kind: 'partner', userId: 'user_fake_a' })).toBe('partner:user_fake_a')
  })
})

describe('the partner cookie never passes an owner check', () => {
  beforeEach(() => { ctl.jar.set(PARTNER_COOKIE, TOKEN) })

  it('isValidSessionValue (proxy.ts) refuses it', () => {
    expect(isValidSessionValue(TOKEN)).toBe(false)
  })

  it('hasMobileSession and mobileAuthOk refuse it, in the cookie and in the header', async () => {
    expect(await hasMobileSession()).toBe(false)
    expect(await mobileAuthOk(new Request('http://x/api/mobile/finance'))).toBe(false)
    expect(await mobileAuthOk(new Request('http://x/api/mobile/finance', { headers: { 'x-mobile-token': TOKEN } }))).toBe(false)
    // Even its value in the owner's cookie is not a session.
    ctl.jar.set(MOBILE_COOKIE, TOKEN)
    expect(await hasMobileSession()).toBe(false)
  })

  it('getViewer (the desktop site) does not see a viewer in it', async () => {
    expect(await getViewer()).toBeNull()
    ctl.clerkUserId = 'user_fake_b'
    expect(await getViewer()).toEqual({ kind: 'partner', userId: 'user_fake_b' })
  })

  it('proxy.ts still checks the owner cookie only', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const src = fs.readFileSync(path.resolve(__dirname, '../../proxy.ts'), 'utf8')
    expect(src).not.toMatch(/opero_p|PARTNER_COOKIE|partnerLinks|mobileViewer/)
    expect(src).toMatch(/isValidSessionValue\(request\.cookies\.get\(MOBILE_COOKIE\)/)
  })
})

describe('GET /api/mobile/unlock?p=', () => {
  let ip = 0
  // A fresh address per call: the limiter is shared with the owner path.
  const get = (qs: string) => unlock.GET(new NextRequest(`https://app.test/api/mobile/unlock?${qs}`, {
    headers: { 'x-forwarded-for': `10.9.0.${++ip}`, host: 'app.test', 'x-forwarded-proto': 'https' },
  }))

  it('a link on file sets opero_p (HttpOnly, a year) and lands on /m, whatever `to` says', async () => {
    for (const qs of [`p=${TOKEN}`, `p=${TOKEN}&to=desktop`, `p=${TOKEN}&to=https://evil.test`]) {
      const res = await get(qs)
      expect(res.status).toBe(307)
      expect(new URL(res.headers.get('location')!).pathname).toBe('/m')
      expect(res.headers.get('cache-control')).toMatch(/no-store/)
      const c = res.cookies.get(PARTNER_COOKIE)!
      expect(c.value).toBe(TOKEN)
      expect(c.httpOnly).toBe(true)
      expect(c.sameSite).toBe('lax')
      expect(c.path).toBe('/')
      expect(c.maxAge).toBe(60 * 60 * 24 * 365)
      // The owner's cookie is never set nor cleared here.
      expect(res.cookies.get(MOBILE_COOKIE)).toBeUndefined()
    }
    expect(ctl.sql.some(q => /UPDATE mobile_partner_links SET last_used_at/.test(q.sql) && q.params[0] === 7)).toBe(true)
  })

  it('a revoked, unknown or malformed token is the plain 404, with no cookie', async () => {
    for (const qs of [`p=${REVOKED}`, `p=${newToken()}`, 'p=abc', 'p=']) {
      const res = await get(qs)
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('Not found')
      expect(res.cookies.get(PARTNER_COOKIE)).toBeUndefined()
    }
  })

  it('a database failure never lets anyone in', async () => {
    ctl.dbDown = true
    const res = await get(`p=${TOKEN}`)
    expect(res.status).toBe(503)
    expect(res.cookies.get(PARTNER_COOKIE)).toBeUndefined()
  })

  it('k= is still the owner path (a partner token there is a 404)', async () => {
    const owner = await get(`k=${encodeURIComponent(OWNER_TOKEN)}`)
    expect(owner.status).toBe(307)
    expect(owner.cookies.get(MOBILE_COOKIE)?.value).toBe(makeSessionCookie())
    expect(owner.cookies.get(PARTNER_COOKIE)).toBeUndefined()
    const wrong = await get(`k=${TOKEN}`)
    expect(wrong.status).toBe(404)
    // Both given: the owner path decides.
    const both = await get(`k=${encodeURIComponent(OWNER_TOKEN)}&p=${TOKEN}`)
    expect(both.cookies.get(MOBILE_COOKIE)?.value).toBe(makeSessionCookie())
    expect(both.cookies.get(PARTNER_COOKIE)).toBeUndefined()
  })

  it('shares the rate limit: the 11th try from one address is a 429', async () => {
    const req = () => unlock.GET(new NextRequest(`https://app.test/api/mobile/unlock?p=${newToken()}`, {
      headers: { 'x-forwarded-for': '10.8.0.1' },
    }))
    for (let i = 0; i < 10; i++) expect((await req()).status).toBe(404)
    expect((await req()).status).toBe(429)
  })

  it('DELETE signs the device out of both cookies', async () => {
    const res = await unlock.DELETE()
    expect(res.cookies.get(MOBILE_COOKIE)?.maxAge).toBe(0)
    expect(res.cookies.get(PARTNER_COOKIE)?.maxAge).toBe(0)
  })
})
