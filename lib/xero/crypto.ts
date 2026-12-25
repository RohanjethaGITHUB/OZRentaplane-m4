import 'server-only'

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { xeroClientSecret } from './config'

/**
 * Xero tokens are stored encrypted (AES-256-GCM). The key comes from
 * XERO_TOKEN_KEY when set, otherwise it is derived from the client secret, so
 * no extra setup is needed. Rotating the secret simply means reconnecting.
 */
function tokenKey(): Buffer {
  const material = process.env.XERO_TOKEN_KEY?.trim() || xeroClientSecret()
  if (!material) throw new Error('Xero is not configured (XERO_CLIENT_SECRET is missing).')
  return createHash('sha256').update(`oz-xero-token:${material}`).digest()
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', tokenKey(), iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${body.toString('base64')}`
}

export function decryptToken(stored: string): string {
  const [version, ivB64, tagB64, bodyB64] = stored.split('.')
  if (version !== 'v1' || !ivB64 || !tagB64 || !bodyB64) throw new Error('Stored Xero token has an unknown format.')
  const decipher = createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(bodyB64, 'base64')), decipher.final()]).toString('utf8')
}

/**
 * Xero signs every webhook delivery: base64(HMAC-SHA256(raw body, webhook key))
 * in the x-xero-signature header. Constant-time compare.
 */
export function isValidXeroSignature(rawBody: string, signature: string | null, webhookKey: string): boolean {
  if (!signature) return false
  const expected = createHmac('sha256', webhookKey).update(rawBody, 'utf8').digest('base64')
  const a = Buffer.from(expected)
  const b = Buffer.from(signature)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function randomState(): string {
  return randomBytes(24).toString('base64url')
}
