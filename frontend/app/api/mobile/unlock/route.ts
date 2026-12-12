import { NextRequest, NextResponse } from 'next/server'
import { isValidToken, makeSessionCookie, rateLimited, MOBILE_COOKIE } from '@/lib/mobileAuth'
import { clientIp, unlockTarget } from '@/lib/integrations/request'
import {
  hashPartnerToken, isPartnerTokenShape, lookupPartnerLink, PARTNER_COOKIE, touchPartnerLink,
} from '@/lib/partnerLinks'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Public origin of the app.
 *
 * Behind Railway's proxy `req.nextUrl.origin` is the container's own address
 * (https://localhost:8080), so redirecting to it dead-ends the user's browser.
 * The configured public URL is preferred because, unlike the forwarded host
 * header, it cannot be set by the caller. The redirect PATH is never taken
 * from the request (see unlockTarget).
 */
function appOrigin(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL
  if (configured) return configured.replace(/\/+$/, '')

  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
  if (host) {
    const proto = req.headers.get('x-forwarded-proto')?.split(',')[0].trim() ?? 'https'
    return `${proto}://${host}`
  }
  return req.nextUrl.origin
}

/**
 * Magic-link unlock: /api/mobile/unlock?k=<token>[&to=desktop]
 *
 * Exchanges the token for an HttpOnly session cookie and redirects so the
 * secret leaves the URL bar, browser history and any Referer header. The same
 * cookie unlocks every store on the phone (/m) and on the desktop site (/):
 * `to=desktop` lands on '/', anything else on '/m'. Only those two targets
 * exist, so this cannot be used as an open redirect.
 */
export async function GET(req: NextRequest) {
  if (rateLimited(clientIp(req.headers))) {
    return new NextResponse('Too many attempts', { status: 429 })
  }

  const sp = req.nextUrl.searchParams
  if (!sp.has('k') && sp.has('p')) return partnerUnlock(req, sp.get('p'))

  if (!isValidToken(req.nextUrl.searchParams.get('k'))) {
    // Same response as any unknown path — don't confirm the route exists.
    return new NextResponse('Not found', { status: 404 })
  }

  const value = makeSessionCookie()
  if (!value) return new NextResponse('Not configured', { status: 500 })

  const target = unlockTarget(req.nextUrl.searchParams.get('to'))
  const res = NextResponse.redirect(new URL(target, appOrigin(req)))
  // Safari will happily reuse a remembered redirect target, which strands the
  // user if this URL's destination ever changes. Never let it be cached.
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.cookies.set(MOBILE_COOKIE, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  })
  return res
}

/**
 * Partner link: /api/mobile/unlock?p=<token> (lib/partnerLinks).
 *
 * A link on file and not revoked sets the opero_p cookie (the raw token: the
 * table only has its hash) and lands on /m, ALWAYS: `to` is ignored, a partner
 * never gets the desktop through here. Anything else is the plain 404. An
 * owner cookie already on the device is left alone (the owner wins on /m).
 */
async function partnerUnlock(req: NextRequest, token: string | null): Promise<NextResponse> {
  if (!isPartnerTokenShape(token)) return new NextResponse('Not found', { status: 404 })
  let link
  try {
    link = await lookupPartnerLink(hashPartnerToken(token))
  } catch (err) {
    console.error('[unlock] partner link lookup failed:', (err as Error).message)
    return new NextResponse('Unavailable', { status: 503 })
  }
  if (!link || link.revoked) return new NextResponse('Not found', { status: 404 })
  await touchPartnerLink(link.id)

  const res = NextResponse.redirect(new URL('/m', appOrigin(req)))
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.cookies.set(PARTNER_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  })
  return res
}

/** Sign this device out: the owner's cookie and a partner link's alike. */
export async function DELETE() {
  const res = NextResponse.json({ ok: true })
  res.cookies.set(MOBILE_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 })
  res.cookies.set(PARTNER_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 })
  return res
}
