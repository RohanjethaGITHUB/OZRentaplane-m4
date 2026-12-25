import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  XERO_API_BASE,
  XERO_CONNECTIONS_URL,
  XERO_REVOKE_URL,
  XERO_TOKEN_URL,
  xeroClientId,
  xeroClientSecret,
  xeroRedirectUri,
} from './config'
import { decryptToken, encryptToken } from './crypto'

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Xero is not connected / connection expired. Not retried until reconnected. */
export class XeroNotConnectedError extends Error {
  constructor(message = 'Xero is not connected.') {
    super(message)
    this.name = 'XeroNotConnectedError'
  }
}

/** Any non-2xx answer from Xero. `retryable` = try again later. */
export class XeroApiError extends Error {
  status: number
  retryable: boolean
  retryAfterSeconds: number | null
  constructor(message: string, status: number, retryable: boolean, retryAfterSeconds: number | null = null) {
    super(message)
    this.name = 'XeroApiError'
    this.status = status
    this.retryable = retryable
    this.retryAfterSeconds = retryAfterSeconds
  }
}

const REQUEST_TIMEOUT_MS = 15_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function basicAuthHeader(): string {
  const id = xeroClientId()
  const secret = xeroClientSecret()
  if (!id || !secret) throw new XeroNotConnectedError('Xero app keys are missing (XERO_CLIENT_ID / XERO_CLIENT_SECRET).')
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`
}

// ─── OAuth ───────────────────────────────────────────────────────────────────

type TokenResponse = {
  access_token: string
  refresh_token: string
  expires_in: number
  scope?: string
}

async function tokenRequest(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(XERO_TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basicAuthHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store',
  })
  const json = (await res.json().catch(() => null)) as (TokenResponse & { error?: string }) | null
  if (!res.ok || !json?.access_token) {
    const code = json?.error ?? `HTTP ${res.status}`
    // invalid_grant = refresh token expired/revoked → the admin must reconnect.
    if (code === 'invalid_grant' || code === 'unauthorized_client') {
      throw new XeroNotConnectedError('The Xero connection has expired. Please reconnect Xero.')
    }
    throw new XeroApiError(`Xero sign-in failed (${code}).`, res.status, res.status >= 500)
  }
  return json
}

export async function exchangeCodeForTokens(code: string): Promise<TokenResponse> {
  return tokenRequest(
    new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: xeroRedirectUri() }),
  )
}

export type XeroTenantConnection = {
  id: string
  tenantId: string
  tenantType: string
  tenantName: string | null
  authEventId?: string | null
  createdDateUtc?: string | null
}

export async function fetchConnections(accessToken: string): Promise<XeroTenantConnection[]> {
  const res = await fetch(XERO_CONNECTIONS_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store',
  })
  if (!res.ok) throw new XeroApiError(`Could not read Xero organisations (HTTP ${res.status}).`, res.status, res.status >= 500)
  return ((await res.json()) as XeroTenantConnection[]) ?? []
}

/** The auth event id in a Xero access token tells which consent created it. */
export function authEventIdFromAccessToken(accessToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return typeof payload?.authentication_event_id === 'string' ? payload.authentication_event_id : null
  } catch {
    return null
  }
}

export async function saveConnection(
  admin: SupabaseClient,
  input: { tokens: TokenResponse; connection: XeroTenantConnection; userId: string },
) {
  const now = Date.now()
  const { error } = await admin
    .from('xero_connection')
    .update({
      status: 'connected',
      tenant_id: input.connection.tenantId,
      tenant_name: input.connection.tenantName,
      connection_id: input.connection.id,
      access_token_enc: encryptToken(input.tokens.access_token),
      refresh_token_enc: encryptToken(input.tokens.refresh_token),
      access_expires_at: new Date(now + (input.tokens.expires_in - 60) * 1000).toISOString(),
      refresh_lock_until: null,
      scopes: input.tokens.scope ?? null,
      connected_by: input.userId,
      connected_at: new Date(now).toISOString(),
      last_error: null,
      last_error_at: null,
      updated_at: new Date(now).toISOString(),
    })
    .eq('id', 1)
  if (error) throw new Error(`Could not save the Xero connection: ${error.message}`)
}

export async function markConnectionError(admin: SupabaseClient, message: string, disconnect = false) {
  await admin
    .from('xero_connection')
    .update({
      ...(disconnect ? { status: 'error' } : {}),
      last_error: message.slice(0, 500),
      last_error_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1)
}

/** Revokes the tokens at Xero (best effort) and forgets them locally. */
export async function disconnectXero(admin: SupabaseClient) {
  const { data: row } = await admin.from('xero_connection').select('refresh_token_enc').eq('id', 1).maybeSingle()
  if (row?.refresh_token_enc) {
    try {
      await fetch(XERO_REVOKE_URL, {
        method: 'POST',
        headers: { Authorization: basicAuthHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: decryptToken(row.refresh_token_enc) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      console.warn('[xero] token revoke failed (continuing with local disconnect):', (err as Error)?.message)
    }
  }
  await admin
    .from('xero_connection')
    .update({
      status: 'disconnected',
      access_token_enc: null,
      refresh_token_enc: null,
      access_expires_at: null,
      refresh_lock_until: null,
      connection_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1)
}

// ─── Access token with a refresh lease ───────────────────────────────────────
// Xero refresh tokens rotate on every use. Only one process may refresh at a
// time: it takes a 30 s lease on the connection row; others wait for it.

type ConnectionRow = {
  status: string
  tenant_id: string | null
  access_token_enc: string | null
  refresh_token_enc: string | null
  access_expires_at: string | null
}

export type XeroSession = { accessToken: string; tenantId: string }

function usableSession(row: ConnectionRow | null): XeroSession | null {
  if (!row || row.status !== 'connected' || !row.tenant_id || !row.access_token_enc || !row.access_expires_at) return null
  if (new Date(row.access_expires_at).getTime() <= Date.now() + 30_000) return null
  return { accessToken: decryptToken(row.access_token_enc), tenantId: row.tenant_id }
}

async function readConnection(admin: SupabaseClient): Promise<ConnectionRow | null> {
  const { data } = await admin
    .from('xero_connection')
    .select('status, tenant_id, access_token_enc, refresh_token_enc, access_expires_at')
    .eq('id', 1)
    .maybeSingle()
  return (data as ConnectionRow | null) ?? null
}

export async function getXeroSession(admin: SupabaseClient, forceRefresh = false): Promise<XeroSession> {
  const current = await readConnection(admin)
  if (!current || current.status !== 'connected' || !current.refresh_token_enc || !current.tenant_id) {
    throw new XeroNotConnectedError()
  }
  if (!forceRefresh) {
    const ready = usableSession(current)
    if (ready) return ready
  }

  const nowIso = new Date().toISOString()
  const { data: claimed } = await admin
    .from('xero_connection')
    .update({ refresh_lock_until: new Date(Date.now() + 30_000).toISOString() })
    .eq('id', 1)
    .or(`refresh_lock_until.is.null,refresh_lock_until.lt."${nowIso}"`)
    .select('status, tenant_id, access_token_enc, refresh_token_enc, access_expires_at')
    .maybeSingle()

  if (!claimed) {
    // Someone else is refreshing: wait for their result.
    for (let i = 0; i < 16; i++) {
      await sleep(500)
      const ready = usableSession(await readConnection(admin))
      if (ready) return ready
    }
    throw new XeroApiError('Timed out waiting for the Xero token refresh.', 503, true)
  }

  const releaseLock = () => admin.from('xero_connection').update({ refresh_lock_until: null }).eq('id', 1)

  try {
    const row = claimed as ConnectionRow
    // Another process may have refreshed between our read and the claim.
    if (!forceRefresh) {
      const ready = usableSession(row)
      if (ready) {
        await releaseLock()
        return ready
      }
    }
    if (!row.refresh_token_enc || row.status !== 'connected' || !row.tenant_id) throw new XeroNotConnectedError()

    const tokens = await tokenRequest(
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: decryptToken(row.refresh_token_enc) }),
    )
    const { error } = await admin
      .from('xero_connection')
      .update({
        access_token_enc: encryptToken(tokens.access_token),
        refresh_token_enc: encryptToken(tokens.refresh_token),
        access_expires_at: new Date(Date.now() + (tokens.expires_in - 60) * 1000).toISOString(),
        refresh_lock_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', 1)
    if (error) throw new Error(`Could not store the refreshed Xero token: ${error.message}`)
    return { accessToken: tokens.access_token, tenantId: row.tenant_id }
  } catch (err) {
    if (err instanceof XeroNotConnectedError) {
      await admin
        .from('xero_connection')
        .update({
          status: 'error',
          refresh_lock_until: null,
          last_error: err.message,
          last_error_at: new Date().toISOString(),
        })
        .eq('id', 1)
    } else {
      await releaseLock()
    }
    throw err
  }
}

// ─── API request wrapper ─────────────────────────────────────────────────────

function describeXeroError(json: any, status: number): string {
  const validation: string[] = []
  for (const element of json?.Elements ?? []) {
    for (const v of element?.ValidationErrors ?? []) if (v?.Message) validation.push(v.Message)
  }
  if (validation.length > 0) return validation.join('; ')
  return json?.Detail || json?.Message || json?.Title || `HTTP ${status}`
}

export async function xeroRequest<T = any>(
  admin: SupabaseClient,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options: { body?: unknown; idempotencyKey?: string; query?: Record<string, string> } = {},
): Promise<T> {
  let session = await getXeroSession(admin)
  const url = new URL(`${XERO_API_BASE}${path}`)
  for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v)

  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          'xero-tenant-id': session.tenantId,
          Accept: 'application/json',
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: 'no-store',
      })
    } catch (err) {
      if (attempt < 2) {
        await sleep(800)
        continue
      }
      throw new XeroApiError(`Could not reach Xero: ${(err as Error)?.message ?? 'network error'}`, 0, true)
    }

    if (res.status === 401 && attempt === 0) {
      session = await getXeroSession(admin, true)
      continue
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after') ?? '60')
      if (retryAfter <= 5 && attempt < 2) {
        await sleep(retryAfter * 1000)
        continue
      }
      throw new XeroApiError('Xero rate limit reached; will retry later.', 429, true, Number.isFinite(retryAfter) ? retryAfter : 60)
    }
    if (res.status >= 500 && attempt < 2) {
      await sleep(1000)
      continue
    }

    const json = await res.json().catch(() => null)
    if (!res.ok) {
      if (res.status === 403) {
        throw new XeroApiError(
          'Xero refused the request (403). Check the app scopes and that the connected user still has access.',
          403,
          false,
        )
      }
      throw new XeroApiError(describeXeroError(json, res.status), res.status, res.status >= 500)
    }
    return json as T
  }
  throw new XeroApiError('Xero request failed after retries.', 503, true)
}

// ─── Contacts ────────────────────────────────────────────────────────────────

function whereString(value: string): string {
  return value.replace(/["\\]/g, '').trim()
}

export type XeroCustomer = {
  customerId: string
  fullName: string
  firstName?: string | null
  lastName?: string | null
  email?: string | null
  phone?: string | null
}

export async function findOrCreateContact(admin: SupabaseClient, customer: XeroCustomer): Promise<string> {
  const { tenantId } = await getXeroSession(admin)

  const { data: cached } = await admin
    .from('xero_contacts')
    .select('xero_contact_id')
    .eq('customer_id', customer.customerId)
    .eq('tenant_id', tenantId)
    .maybeSingle()
  if (cached?.xero_contact_id) return cached.xero_contact_id

  const remember = async (contactId: string) => {
    await admin
      .from('xero_contacts')
      .upsert({ customer_id: customer.customerId, tenant_id: tenantId, xero_contact_id: contactId }, { onConflict: 'customer_id,tenant_id' })
    return contactId
  }

  const email = customer.email?.trim().toLowerCase() || null
  if (email) {
    const found = await xeroRequest(admin, 'GET', '/Contacts', {
      query: { where: `EmailAddress!=null&&EmailAddress.ToLower()=="${whereString(email)}"`, summaryOnly: 'true' },
    }).catch(() => null)
    const match = found?.Contacts?.find((c: any) => c?.ContactStatus !== 'ARCHIVED')
    if (match?.ContactID) return remember(match.ContactID)
  }

  const name = whereString(customer.fullName) || email || `Customer ${customer.customerId.slice(0, 8)}`
  try {
    const created = await xeroRequest(admin, 'PUT', '/Contacts', {
      idempotencyKey: `oz-contact-${tenantId}-${customer.customerId}`,
      body: {
        Contacts: [
          {
            Name: name,
            FirstName: customer.firstName || undefined,
            LastName: customer.lastName || undefined,
            EmailAddress: email || undefined,
            Phones: customer.phone ? [{ PhoneType: 'MOBILE', PhoneNumber: customer.phone }] : undefined,
          },
        ],
      },
    })
    const id = created?.Contacts?.[0]?.ContactID
    if (!id) throw new XeroApiError('Xero did not return the new contact.', 500, true)
    return remember(id)
  } catch (err) {
    // Contact names must be unique in Xero. Reuse the existing one.
    if (err instanceof XeroApiError && /already assigned|already exists/i.test(err.message)) {
      const byName = await xeroRequest(admin, 'GET', '/Contacts', {
        query: { where: `Name=="${name}"`, summaryOnly: 'true' },
      })
      const match = byName?.Contacts?.[0]
      if (match?.ContactID) return remember(match.ContactID)
    }
    throw err
  }
}

// ─── Invoices ────────────────────────────────────────────────────────────────

export type XeroInvoiceSnapshot = {
  invoiceId: string
  invoiceNumber: string | null
  status: string
  totalCents: number
  amountPaidCents: number
  amountCreditedCents: number
  amountDueCents: number
  fullyPaidOn: string | null
}

const toCents = (value: unknown) => Math.round(Number(value ?? 0) * 100)

/** Xero dates look like "/Date(1700000000000+0000)/". */
function parseXeroDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const ms = /\/Date\((-?\d+)/.exec(value)?.[1]
  if (ms) return new Date(Number(ms)).toISOString()
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

function snapshot(inv: any): XeroInvoiceSnapshot {
  return {
    invoiceId: inv.InvoiceID,
    invoiceNumber: inv.InvoiceNumber ?? null,
    status: inv.Status,
    totalCents: toCents(inv.Total),
    amountPaidCents: toCents(inv.AmountPaid),
    amountCreditedCents: toCents(inv.AmountCredited),
    amountDueCents: toCents(inv.AmountDue),
    fullyPaidOn: parseXeroDate(inv.FullyPaidOnDate),
  }
}

export async function createSalesInvoice(
  admin: SupabaseClient,
  input: {
    idempotencyKey: string
    contactId: string
    reference: string
    description: string
    amountCents: number
    accountCode: string
    taxType: string
    date: string
    dueDate: string
  },
): Promise<XeroInvoiceSnapshot> {
  const json = await xeroRequest(admin, 'PUT', '/Invoices', {
    idempotencyKey: input.idempotencyKey,
    body: {
      Invoices: [
        {
          Type: 'ACCREC',
          Contact: { ContactID: input.contactId },
          Date: input.date,
          DueDate: input.dueDate,
          Reference: input.reference,
          Status: 'AUTHORISED',
          LineAmountTypes: 'Inclusive',
          LineItems: [
            {
              Description: input.description,
              Quantity: 1,
              UnitAmount: input.amountCents / 100,
              AccountCode: input.accountCode,
              TaxType: input.taxType,
            },
          ],
        },
      ],
    },
  })
  const inv = json?.Invoices?.[0]
  if (!inv?.InvoiceID) throw new XeroApiError('Xero did not return the new invoice.', 500, true)
  return snapshot(inv)
}

/** Up to 40 invoices per call (keeps the URL short). */
export async function getInvoicesByIds(admin: SupabaseClient, ids: string[]): Promise<Map<string, XeroInvoiceSnapshot>> {
  const out = new Map<string, XeroInvoiceSnapshot>()
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40)
    const json = await xeroRequest(admin, 'GET', '/Invoices', { query: { IDs: chunk.join(','), page: '1' } })
    for (const inv of json?.Invoices ?? []) if (inv?.InvoiceID) out.set(inv.InvoiceID, snapshot(inv))
  }
  return out
}

export async function voidInvoice(admin: SupabaseClient, invoiceId: string): Promise<XeroInvoiceSnapshot> {
  const json = await xeroRequest(admin, 'POST', `/Invoices/${encodeURIComponent(invoiceId)}`, {
    body: { Invoices: [{ InvoiceID: invoiceId, Status: 'VOIDED' }] },
  })
  const inv = json?.Invoices?.[0]
  if (!inv?.InvoiceID) throw new XeroApiError('Xero did not confirm the void.', 500, true)
  return snapshot(inv)
}

/**
 * Extra money from this customer that Xero is holding as an unallocated
 * overpayment (e.g. they sent $2,050 for a $2,000 invoice and the bank line
 * was reconciled as "invoice + overpayment"). Only counts overpayments dated
 * on or after `sinceIso`, so an old credit the business chose to keep does not
 * hold every later payment. Read-only. Returns null when Xero cannot be asked
 * (the caller then carries on as before).
 */
export async function getRecentOverpaymentCents(
  admin: SupabaseClient,
  contactId: string,
  sinceIso: string,
): Promise<number | null> {
  try {
    const json = await xeroRequest(admin, 'GET', '/Overpayments', {
      query: { where: `Contact.ContactID==Guid("${contactId}") AND Status=="AUTHORISED"`, page: '1' },
    })
    const since = new Date(sinceIso).getTime()
    let total = 0
    for (const op of json?.Overpayments ?? []) {
      const remaining = toCents(op?.RemainingCredit)
      if (remaining <= 0) continue
      const dated = parseXeroDate(op?.Date)
      if (dated && new Date(dated).getTime() < since) continue
      total += remaining
    }
    return total
  } catch (err) {
    console.warn('[xero] could not check overpayments (non-fatal):', err instanceof Error ? err.message : err)
    return null
  }
}
