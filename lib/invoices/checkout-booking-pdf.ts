import 'server-only'

import { generateInvoicePdf, type InvoiceLineItem, type FlightMeterDetails } from './pdf'
import { storeInvoicePdf } from './pdf-storage'

type CheckoutBookingPdfResult = Awaited<ReturnType<typeof storeInvoicePdf>>

function roundToCents(value: number): number {
  return Math.round(value * 100) / 100
}

function formatPaymentMethod(method: string | null): string | null {
  if (!method) return null
  if (method === 'bank_transfer') return 'Bank transfer'
  if (method === 'stripe' || method === 'card') return 'Card (online)'
  if (method === 'cash') return 'Cash'
  if (method === 'card_in_person') return 'Card (in person)'
  if (method === 'account_credit') return 'Account credit'
  return method.replace(/_/g, ' ')
}

function cleanAircraftModel(model: string | null | undefined, reg: string): string {
  if (!model) return 'Cessna 172N'
  let cleaned = model.replace(new RegExp(`^${reg}\\s*[·—\\-–]?\\s*`, 'i'), '').trim()
  if (cleaned.toLowerCase() === 'cessna 172') {
    cleaned = 'Cessna 172N'
  }
  return cleaned || 'Cessna 172N'
}

export async function generateCheckoutBookingInvoicePdf(params: {
  supabase: any
  bookingId: string
  invoiceId?: string | null
}): Promise<CheckoutBookingPdfResult | null> {
  const { supabase, bookingId, invoiceId } = params

  // 1. Fetch booking
  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .select('id, booking_owner_user_id, booking_type, scheduled_start, booking_reference, aircraft ( registration, display_name, aircraft_type )')
    .eq('id', bookingId)
    .maybeSingle()

  if (bookingErr || !booking) {
    throw new Error(bookingErr?.message ?? 'Booking not found for checkout invoice PDF generation.')
  }

  // 2. Fetch checkout invoice
  const invQuery = supabase
    .from('checkout_invoices')
    .select(`
      id,
      status,
      invoice_number,
      subtotal_cents,
      total_paid_cents,
      advance_applied_cents,
      stripe_amount_due_cents,
      online_payment_surcharge_cents,
      stripe_gross_amount_cents,
      checkout_duration_hours,
      checkout_rate_cents_per_hour,
      checkout_calculated_amount_cents,
      checkout_landing_subtotal_cents,
      checkout_final_amount_cents,
      vdo_reading,
      vdo_start_reading,
      vdo_end_reading,
      payment_method,
      created_at,
      paid_at,
      customer_id,
      waiver_reason,
      block_time_hours_deducted,
      block_time_hours_after,
      discount_cents,
      discount_reason
    `)

  if (invoiceId) {
    invQuery.eq('id', invoiceId)
  } else {
    invQuery.eq('booking_id', bookingId).order('created_at', { ascending: false }).limit(1)
  }

  const { data: chkInvoice, error: invErr } = await invQuery.maybeSingle()
  if (invErr || !chkInvoice) {
    throw new Error(invErr?.message ?? 'Checkout invoice not found for PDF generation.')
  }

  // 3. Parallel queries: Customer profile, landing charges, flight logs
  const custId = chkInvoice.customer_id ?? booking.booking_owner_user_id
  const [
    { data: custProfile },
    { data: landingCharges },
    { data: flightLog },
  ] = await Promise.all([
    custId
      ? supabase.from('profiles').select('full_name, first_name, last_name, email, phone_country_code, phone_number').eq('id', custId).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from('checkout_landing_charges')
      .select('landing_count, unit_amount_cents, total_amount_cents, airports(icao_code, name)')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true }),
    supabase
      .from('aircraft_flight_logs')
      .select('vdo_start, vdo_stop, vdo_total, tacho_start, tacho_stop, tacho_total, air_switch_start, air_switch_stop, air_switch_total, flight_time_hours, landings')
      .eq('related_booking_id', bookingId)
      .maybeSingle(),
  ])

  const billToName =
    custProfile?.full_name?.trim() ||
    [custProfile?.first_name, custProfile?.last_name].filter(Boolean).join(' ') ||
    'Pilot'

  const billToEmail = custProfile?.email ?? '—'
  const billToPhone = custProfile?.phone_number
    ? [custProfile.phone_country_code, custProfile.phone_number].filter(Boolean).join(' ')
    : null

  const isPaid = chkInvoice.status === 'paid'
  // Black Friday free checkout (migrations 115/121): shown as a discount line,
  // not as a waiver, so the totals match what the pilot actually paid / owes.
  const isPromo = (chkInvoice.waiver_reason ?? '').startsWith('Promotion:')
  const promoLandingCharged = isPromo && (chkInvoice.waiver_reason ?? '').includes('landing fees charged')
  const isWaived = !isPromo && (chkInvoice.status === 'waived' || Boolean(chkInvoice.waiver_reason))
  const invoiceNumber = chkInvoice.invoice_number ?? `CHK-${chkInvoice.id.slice(0, 8).toUpperCase()}`

  const rawAircraft = booking.aircraft
  const aircraftObj = Array.isArray(rawAircraft) ? rawAircraft[0] : rawAircraft
  const aircraftReg = (aircraftObj as { display_name?: string; registration?: string; aircraft_type?: string } | null)?.registration || 'VH-KZG'
  const rawModel = (aircraftObj as { display_name?: string; registration?: string; aircraft_type?: string } | null)?.aircraft_type ||
                   (aircraftObj as { display_name?: string; registration?: string; aircraft_type?: string } | null)?.display_name ||
                   'Cessna 172N'
  const aircraftModel = cleanAircraftModel(rawModel, aircraftReg)

  // Checkout flight time paid from the block time package (migration 124).
  const btDeducted = chkInvoice.block_time_hours_deducted != null ? Number(chkInvoice.block_time_hours_deducted) : null
  const btAfter = chkInvoice.block_time_hours_after != null ? Number(chkInvoice.block_time_hours_after) : null
  const isBlockTime = btDeducted != null && btDeducted > 0

  const statusLabel = isPaid ? 'PAID' : isWaived ? 'WAIVED' : 'PAYMENT REQUIRED'
  const footerNote = isBlockTime
    ? `Your checkout flight time (${btDeducted!.toFixed(1)}h) was deducted from your block time package${btAfter != null ? ` — ${btAfter.toFixed(1)}h remaining` : ''}. ${isPaid ? 'This receipt confirms payment of the remaining charges.' : 'Only the charges shown are payable.'} All prices include GST.`
    : isPromo && !promoLandingCharged
    ? 'Your checkout flight and landing fees were covered by the free checkout included with your Black Friday block time package. Nothing to pay.'
    : isPromo && isPaid
    ? 'Your checkout flight was covered by your Black Friday free checkout. This receipt confirms payment of the landing fees. All prices include GST.'
    : isPromo
    ? 'Your checkout flight is covered by your Black Friday free checkout. Only the landing fees are payable. All prices include GST.'
    : isPaid
    ? 'This receipt confirms full payment for your checkout flight. All prices include GST.'
    : isWaived
    ? `This checkout invoice has been waived by operations management${chkInvoice.waiver_reason ? `: ${chkInvoice.waiver_reason}` : ''}. No payment is required.`
    : 'All prices include GST. Payment is required to complete your checkout certification.'

  // VDO and flight calculations
  const vdoStart = chkInvoice.vdo_start_reading != null
    ? Number(chkInvoice.vdo_start_reading)
    : flightLog?.vdo_start != null
    ? Number(flightLog.vdo_start)
    : null

  const vdoEnd = chkInvoice.vdo_end_reading != null
    ? Number(chkInvoice.vdo_end_reading)
    : flightLog?.vdo_stop != null
    ? Number(flightLog.vdo_stop)
    : null

  const vdoHours = Number(
    chkInvoice.vdo_reading ??
    chkInvoice.checkout_duration_hours ??
    flightLog?.vdo_total ??
    (vdoStart != null && vdoEnd != null && vdoEnd > vdoStart ? roundToCents(vdoEnd - vdoStart) : null) ??
    flightLog?.flight_time_hours ??
    1.0
  )

  const airswitchStart = flightLog?.air_switch_start != null ? Number(flightLog.air_switch_start) : null
  const airswitchEnd = flightLog?.air_switch_stop != null ? Number(flightLog.air_switch_stop) : null
  const airswitchHours = flightLog?.air_switch_total != null
    ? Number(flightLog.air_switch_total)
    : airswitchStart != null && airswitchEnd != null && airswitchEnd >= airswitchStart
    ? roundToCents(airswitchEnd - airswitchStart)
    : null

  const tachStart = flightLog?.tacho_start != null ? Number(flightLog.tacho_start) : null
  const tachEnd = flightLog?.tacho_stop != null ? Number(flightLog.tacho_stop) : null
  const tachHours = flightLog?.tacho_total != null
    ? Number(flightLog.tacho_total)
    : tachStart != null && tachEnd != null && tachEnd >= tachStart
    ? roundToCents(tachEnd - tachStart)
    : null

  // Rate and Flight Line Item
  const hourlyRate = chkInvoice.checkout_rate_cents_per_hour
    ? roundToCents(chkInvoice.checkout_rate_cents_per_hour / 100)
    : 290.00

  const baseFlightDollars = chkInvoice.checkout_calculated_amount_cents != null
    ? roundToCents(chkInvoice.checkout_calculated_amount_cents / 100)
    : roundToCents(vdoHours * hourlyRate)

  const lineItems: InvoiceLineItem[] = []

  if (isBlockTime) {
    const vdoSuffix = vdoStart != null && vdoEnd != null ? ` (VDO ${vdoStart.toFixed(1)} → ${vdoEnd.toFixed(1)})` : ''
    lineItems.push({
      description: `Checkout Flight Rental — ${aircraftReg} (${aircraftModel})${vdoSuffix} · Block Time deduction (${btDeducted!.toFixed(1)}h deducted${btAfter != null ? ` · ${btAfter.toFixed(1)}h remaining` : ''})`,
      quantity: btDeducted!,
      unitPrice: 0,
      amount: 0,
    })
    const shortfallHours = roundToCents(Math.max(vdoHours - btDeducted!, 0))
    if (shortfallHours > 0 || baseFlightDollars > 0) {
      lineItems.push({
        description: 'Checkout Flight Rental — hours charged at hourly rate (not from block time)',
        quantity: shortfallHours,
        unitPrice: hourlyRate,
        amount: baseFlightDollars,
      })
    }
  } else if (baseFlightDollars > 0 || !isWaived) {
    const vdoSuffix = vdoStart != null && vdoEnd != null ? ` (VDO ${vdoStart.toFixed(1)} → ${vdoEnd.toFixed(1)})` : ''
    lineItems.push({
      description: `Checkout Flight Rental — ${aircraftReg} (${aircraftModel})${vdoSuffix}`,
      quantity: vdoHours,
      unitPrice: hourlyRate,
      amount: baseFlightDollars,
    })
  }

  // Sum landing charges
  let totalLandingsCount = 0

  for (const charge of landingCharges ?? []) {
    const rawAp = charge.airports
    const ap = Array.isArray(rawAp) ? rawAp[0] : rawAp
    const apName = ap?.name || 'Airport'
    const apCode = ap?.icao_code ? `${ap.icao_code} — ` : ''
    const count = Number(charge.landing_count || 1)
    const unit = Number(charge.unit_amount_cents ?? 2895) / 100
    const total = Number(charge.total_amount_cents ?? Math.round(unit * 100 * count)) / 100

    totalLandingsCount += count

    lineItems.push({
      description: `Landing Fee — ${apCode}${apName}`,
      quantity: count,
      unitPrice: unit,
      amount: total,
    })
  }

  // Admin discount (migration 129): a negative line so the items add up to the
  // discounted total stored on the invoice.
  const discountDollars = roundToCents(Number(chkInvoice.discount_cents ?? 0) / 100)
  if (discountDollars > 0) {
    lineItems.push({
      description: `Discount${chkInvoice.discount_reason ? ` — ${chkInvoice.discount_reason}` : ''}`,
      quantity: 1,
      unitPrice: -discountDollars,
      amount: -discountDollars,
    })
  }

  // Black Friday free checkout discount: hire always, landing fees unless charged.
  if (isPromo) {
    const landingDollars = roundToCents(
      lineItems.filter((item) => item.description.startsWith('Landing Fee')).reduce((sum, item) => sum + item.amount, 0),
    )
    const discount = roundToCents(baseFlightDollars + (promoLandingCharged ? 0 : landingDollars))
    if (discount > 0) {
      lineItems.push({
        description: promoLandingCharged
          ? 'Black Friday free checkout — checkout flight included with block time package'
          : 'Black Friday free checkout — flight and landing fees included with block time package',
        quantity: 1,
        unitPrice: -discount,
        amount: -discount,
      })
    }
  }

  // Online Card Payment Surcharge (if paid online via Stripe or surcharge applied)
  const isOnlinePayment = chkInvoice.payment_method === 'stripe' || chkInvoice.payment_method === 'card' || Boolean(chkInvoice.stripe_payment_intent_id)
  let surchargeCents = Number(
    chkInvoice.online_payment_surcharge_cents ||
    (isPaid && isOnlinePayment && chkInvoice.total_paid_cents > chkInvoice.subtotal_cents
      ? chkInvoice.total_paid_cents - chkInvoice.subtotal_cents
      : 0)
  )

  if (surchargeCents <= 0 && isOnlinePayment && (chkInvoice.subtotal_cents ?? 0) > 0) {
    surchargeCents = Math.round(chkInvoice.subtotal_cents * 0.0175 + 30)
  }

  const surchargeDollars = roundToCents(surchargeCents / 100)
  if (surchargeDollars > 0 && isOnlinePayment) {
    lineItems.push({
      description: 'Operational fee',
      quantity: 1,
      unitPrice: surchargeDollars,
      amount: surchargeDollars,
    })
  }

  if (lineItems.length === 0) {
    lineItems.push({
      description: `Checkout flight fee — ${aircraftReg} (${aircraftModel})`,
      quantity: 1,
      unitPrice: isWaived ? 0 : 290.00,
      amount: isWaived ? 0 : 290.00,
    })
  }

  const itemsTotal = roundToCents(lineItems.reduce((sum, item) => sum + item.amount, 0))
  const originalBaseTotal = Number(chkInvoice.subtotal_cents || 29000) / 100
  const displayTotal = isWaived ? originalBaseTotal : itemsTotal
  const subtotal = roundToCents(displayTotal / 1.1)
  const gstAmount = roundToCents(displayTotal - subtotal)
  const amountPaid = isPaid ? displayTotal : 0

  const flightMetrics: FlightMeterDetails = {
    aircraftRegistration: aircraftReg,
    aircraftModel,
    vdoStart,
    vdoEnd,
    vdoHours,
    airswitchStart,
    airswitchEnd,
    airswitchHours,
    tachStart,
    tachEnd,
    tachHours,
    landingsCount: totalLandingsCount || flightLog?.landings || null,
  }

  let resolvedPaymentMethod = chkInvoice.payment_method
  if (!resolvedPaymentMethod || resolvedPaymentMethod === 'stripe' || resolvedPaymentMethod === 'card') {
    if (chkInvoice.stripe_payment_intent_id?.startsWith('manual-cash-')) {
      resolvedPaymentMethod = 'cash'
    } else if (chkInvoice.stripe_payment_intent_id?.startsWith('manual-card_in_person-')) {
      resolvedPaymentMethod = 'card_in_person'
    } else if (chkInvoice.stripe_payment_intent_id?.startsWith('manual-bank_transfer-')) {
      resolvedPaymentMethod = 'bank_transfer'
    } else if (isPaid) {
      const { createAdminClient } = await import('@/lib/supabase/admin')
      const adminSupabase = createAdminClient()
      const ledgerRow = (await adminSupabase
        .from('customer_payment_ledger')
        .select('payment_method')
        .eq('invoice_id', chkInvoice.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()).data
      if (ledgerRow?.payment_method) {
        resolvedPaymentMethod = ledgerRow.payment_method
      }
    }
  }

  const pdfBuffer = await generateInvoicePdf({
    documentKind: isPaid ? 'receipt' : 'tax_invoice',
    invoiceNumber,
    statusLabel,
    createdAt: chkInvoice.created_at ?? new Date().toISOString(),
    paidAt: chkInvoice.paid_at ?? null,
    dueAt: chkInvoice.created_at ?? null,
    paymentMethodLabel: isWaived ? 'Waived (No payment required)' : (isPaid ? (formatPaymentMethod(resolvedPaymentMethod) || 'Card (online)') : '—'),
    billingModeLabel: 'Checkout Flight Assessment',
    bookingRefLabel: booking.booking_reference ? `Booking Ref: ${booking.booking_reference}` : null,
    flightDate: booking.scheduled_start ?? null,
    billToName,
    billToEmail,
    billToPhone,
    lineItems,
    subtotal,
    gstAmount,
    total: displayTotal,
    amountPaid,
    creditAppliedAmount: Number(chkInvoice.advance_applied_cents || 0) / 100,
    footerNote,
    flightMetrics,
  })

  return storeInvoicePdf({
    supabase,
    table: 'checkout_invoices',
    rowId: chkInvoice.id,
    userId: booking.booking_owner_user_id,
    invoiceNumber,
    pdfBuffer,
  })
}
