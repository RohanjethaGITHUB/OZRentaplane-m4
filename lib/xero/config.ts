import 'server-only'

import { getAppUrl } from '@/lib/email/app-url'

/**
 * Xero app settings. Secrets live ONLY in environment variables
 * (.env.local locally, Vercel project settings in production):
 *
 *   XERO_CLIENT_ID      – from developer.xero.com → My Apps → Configuration
 *   XERO_CLIENT_SECRET  – same page ("Generate a secret")
 *   XERO_WEBHOOK_KEY    – Webhooks page of the same app (optional until
 *                         webhooks are set up; the background sync still works)
 *   XERO_REDIRECT_URI   – optional; defaults to <APP_URL>/api/xero/callback
 *   XERO_SCOPES         – optional override of the scopes below
 */

// Apps created after 2 March 2026 must use granular scopes
// (accounting.transactions is rejected with invalid_scope).
const DEFAULT_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'accounting.invoices',
  'accounting.payments.read',
  'accounting.contacts',
  'accounting.settings.read',
].join(' ')

export const XERO_AUTHORIZE_URL = 'https://login.xero.com/identity/connect/authorize'
export const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token'
export const XERO_REVOKE_URL = 'https://identity.xero.com/connect/revocation'
export const XERO_CONNECTIONS_URL = 'https://api.xero.com/connections'
export const XERO_API_BASE = 'https://api.xero.com/api.xro/2.0'

export function xeroClientId(): string | null {
  return process.env.XERO_CLIENT_ID?.trim() || null
}

export function xeroClientSecret(): string | null {
  return process.env.XERO_CLIENT_SECRET?.trim() || null
}

export function xeroWebhookKey(): string | null {
  return process.env.XERO_WEBHOOK_KEY?.trim() || null
}

export function xeroRedirectUri(): string {
  return process.env.XERO_REDIRECT_URI?.trim() || `${getAppUrl().replace(/\/+$/, '')}/api/xero/callback`
}

export function xeroScopes(): string {
  return process.env.XERO_SCOPES?.trim() || DEFAULT_SCOPES
}

/** True when the app keys are present, i.e. "Connect to Xero" can work. */
export function isXeroConfigured(): boolean {
  return Boolean(xeroClientId() && xeroClientSecret())
}
