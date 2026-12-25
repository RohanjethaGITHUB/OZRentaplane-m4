import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  authEventIdFromAccessToken,
  exchangeCodeForTokens,
  fetchConnections,
  saveConnection,
} from '@/lib/xero/client'
import { currentAdminId } from '@/lib/xero/require-admin'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const SETTINGS_PATH = '/admin/settings/xero'

function back(request: NextRequest, query: string) {
  const response = NextResponse.redirect(new URL(`${SETTINGS_PATH}?${query}`, request.url))
  response.cookies.set('xero_oauth_state', '', { path: '/api/xero', maxAge: 0 })
  return response
}

/** Xero sends the admin back here after they click "Allow". */
export async function GET(request: NextRequest) {
  const adminId = await currentAdminId()
  if (!adminId) return NextResponse.redirect(new URL('/login', request.url))

  const params = request.nextUrl.searchParams
  if (params.get('error')) return back(request, `error=${encodeURIComponent(params.get('error') ?? 'denied')}`)

  const state = params.get('state')
  const expected = request.cookies.get('xero_oauth_state')?.value
  if (!state || !expected || state !== expected) return back(request, 'error=state_mismatch')

  const code = params.get('code')
  if (!code) return back(request, 'error=missing_code')

  try {
    const tokens = await exchangeCodeForTokens(code)
    const connections = (await fetchConnections(tokens.access_token)).filter((c) => c.tenantType === 'ORGANISATION')

    // Only the organisation(s) chosen on THIS consent screen.
    const authEventId = authEventIdFromAccessToken(tokens.access_token)
    const chosen = authEventId ? connections.filter((c) => c.authEventId === authEventId) : connections
    const candidates = chosen.length > 0 ? chosen : connections

    if (candidates.length === 0) return back(request, 'error=no_organisation')
    if (candidates.length > 1) return back(request, 'error=multiple_organisations')

    const admin = createAdminClient()
    const { data: previous } = await admin.from('xero_connection').select('tenant_id').eq('id', 1).maybeSingle()
    await saveConnection(admin, { tokens, connection: candidates[0], userId: adminId })

    // Switching organisation (e.g. Demo Company → the real one): links made in
    // the other organisation can never be paid here. Close them; their
    // payments stay reviewable by hand on the website as always.
    if (previous?.tenant_id && previous.tenant_id !== candidates[0].tenantId) {
      await admin
        .from('xero_payment_links')
        .update({
          sync_status: 'cancelled',
          approval_state: 'closed',
          review_reason: 'Belongs to a previously connected Xero organisation.',
          updated_at: new Date().toISOString(),
        })
        .in('sync_status', ['pending', 'created', 'error'])
        // Not-yet-sent links (tenant null) came from the old organisation's
        // testing too: never send those to the new one.
        .or(`tenant_id.is.null,tenant_id.neq.${candidates[0].tenantId}`)
    }
    return back(request, 'connected=1')
  } catch (err) {
    console.error('[xero] connect callback failed:', err)
    return back(request, `error=${encodeURIComponent(((err as Error)?.message ?? 'connect_failed').slice(0, 200))}`)
  }
}
