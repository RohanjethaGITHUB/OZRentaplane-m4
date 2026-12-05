// Landing fee per landing — admin editable (migration 127).
// The airport's default_landing_fee_cents is pre-filled; the admin can change
// it per landing row. Shared by the admin billing forms and server actions.
// Safe to import from client components.

export const DEFAULT_LANDING_FEE_CENTS = 2895
export const MAX_LANDING_FEE_CENTS = 100000 // $1,000 per landing

export type AdminLandingCharge = {
  airportId: string
  landingCount: number
  /** Fee per landing in cents. Omitted = airport default. */
  unitAmountCents?: number
}

/** "28.95" -> 2895. Empty / invalid / out of range -> null. */
export function parseLandingFeeInput(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return null
  const cents = Math.round(num * 100)
  if (cents > MAX_LANDING_FEE_CENTS) return null
  return cents
}

/** 2895 -> "28.95" for a text input. */
export function formatLandingFeeInput(cents: number | null | undefined): string {
  return ((cents ?? DEFAULT_LANDING_FEE_CENTS) / 100).toFixed(2)
}

export function airportDefaultFeeCents(
  airports: { id: string; default_landing_fee_cents?: number | null }[],
  airportId: string,
): number {
  const fee = airports.find((a) => a.id === airportId)?.default_landing_fee_cents
  return typeof fee === 'number' && Number.isFinite(fee) ? fee : DEFAULT_LANDING_FEE_CENTS
}

/**
 * Server-side check of an admin-entered fee. Returns the cents to send to the
 * billing RPC (undefined = use the airport default). Throws a VALIDATION error.
 */
export function validateLandingUnitCents(value: number | null | undefined): number | undefined {
  if (value == null) return undefined
  if (!Number.isInteger(value) || value < 0 || value > MAX_LANDING_FEE_CENTS) {
    throw new Error('VALIDATION: Landing fee must be between $0 and $1,000 per landing.')
  }
  return value
}

/** Rows for the billing RPC's p_landing_charges jsonb. */
export function toLandingChargesJson(rows: AdminLandingCharge[]) {
  return rows
    .filter((row) => row.airportId && row.landingCount > 0)
    .map((row) => {
      const unit = validateLandingUnitCents(row.unitAmountCents)
      return {
        airport_id: row.airportId,
        landing_count: row.landingCount,
        ...(unit != null ? { unit_amount_cents: unit } : {}),
      }
    })
}
