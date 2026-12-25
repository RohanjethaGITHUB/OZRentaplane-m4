import { NextRequest, NextResponse } from 'next/server'
import { XERO_AUTHORIZE_URL, isXeroConfigured, xeroClientId, xeroRedirectUri, xeroScopes } from '@/lib/xero/config'
import { randomState } from '@/lib/xero/crypto'
import { currentAdminId } from '@/lib/xero/require-admin'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const SETTINGS_PATH = '/admin/settings/xero'

/** Admin clicks "Connect to Xero": send them to Xero's consent screen. */
export async function GET(request: NextRequest) {
  const adminId = await currentAdminId()
  if (!adminId) return NextResponse.redirect(new URL('/login', request.url))

  if (!isXeroConfigured()) {
    return NextResponse.redirect(new URL(`${SETTINGS_PATH}?error=not_configured`, request.url))
  }

  const state = randomState()
  const url = new URL(XERO_AUTHORIZE_URL)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', xeroClientId()!)
  url.searchParams.set('redirect_uri', xeroRedirectUri())
  url.searchParams.set('scope', xeroScopes())
  url.searchParams.set('state', state)

  const response = NextResponse.redirect(url)
  // CSRF protection: the callback must return the same state.
  response.cookies.set('xero_oauth_state', state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/xero',
    maxAge: 10 * 60,
  })
  return response
}
