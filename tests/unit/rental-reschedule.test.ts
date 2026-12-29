import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyRentalReschedule,
  formatRentalWindow,
  needsRescheduleApproval,
  RescheduleError,
  resolveRescheduleWindow,
  type ReschedulableBooking,
} from '../../lib/booking/rental-reschedule'
import {
  adminRentalRescheduleRequestEmail,
  rentalRescheduleRejectedEmail,
} from '../../lib/email/templates/rental-reschedule'

// 10 Jan 2027, 8:00 to 10:00 am in Sydney (UTC+11).
const booking: ReschedulableBooking = {
  id: 'b1',
  status: 'confirmed',
  booking_type: 'standard',
  aircraft_id: 'a1',
  scheduled_start: '2027-01-09T21:00:00+00:00',
  scheduled_end: '2027-01-09T23:00:00+00:00',
  estimated_hours: 2,
  estimated_amount: 600,
}
const before = new Date('2027-01-09T15:00:00Z')

type Row = Record<string, any>

/** Small in-memory stand-in for the Supabase query builder. */
function fakeDb(tables: Record<string, Row[]>, hooks: { afterInsert?: (table: string) => void; failUpdate?: string } = {}) {
  let nextId = 1
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= [])
      const filters: Array<(row: Row) => boolean> = []
      let run = (): { data: any; error: any } => ({ data: rows.filter((r) => filters.every((f) => f(r))), error: null })
      const same = (a: any, b: any) =>
        typeof a === 'string' && /^\d{4}-.*T/.test(a) ? Date.parse(a) === Date.parse(b) : a === b
      const query: any = {
        select: () => query,
        eq: (c: string, v: any) => (filters.push((r) => same(r[c], v)), query),
        in: (c: string, v: any[]) => (filters.push((r) => v.includes(r[c])), query),
        lt: (c: string, v: string) => (filters.push((r) => Date.parse(r[c]) < Date.parse(v)), query),
        gt: (c: string, v: string) => (filters.push((r) => Date.parse(r[c]) > Date.parse(v)), query),
        update: (patch: Row) => {
          run = () => {
            if (hooks.failUpdate === table) return { data: null, error: { message: 'update failed' } }
            const hit = rows.filter((r) => filters.every((f) => f(r)))
            hit.forEach((r) => Object.assign(r, patch))
            return { data: hit, error: null }
          }
          return query
        },
        insert: (value: Row | Row[]) => {
          run = () => {
            const added = (Array.isArray(value) ? value : [value]).map((r) => ({ id: `new${nextId++}`, ...r }))
            rows.push(...added)
            hooks.afterInsert?.(table)
            return { data: added, error: null }
          }
          return query
        },
        single: () => query.maybeSingle(),
        maybeSingle: () => {
          const { data, error } = run()
          return Promise.resolve({ data: data?.[0] ?? null, error })
        },
        then: (ok: any, fail: any) => Promise.resolve(run()).then(ok, fail),
      }
      return query
    },
  }
  return client as any
}

function setup(extraBlocks: Row[] = []) {
  return {
    aircraft: [{ id: 'a1', status: 'available', default_preflight_buffer_minutes: 30, default_postflight_buffer_minutes: 0 }],
    bookings: [{ ...booking }] as Row[],
    schedule_blocks: [
      { id: 'old', aircraft_id: 'a1', related_booking_id: 'b1', block_type: 'customer_booking', status: 'active', start_time: booking.scheduled_start, end_time: booking.scheduled_end },
      ...extraBlocks,
    ] as Row[],
    booking_status_history: [] as Row[],
    booking_audit_events: [] as Row[],
  }
}

const move = {
  start: new Date('2027-01-10T02:00:00Z'),
  end: new Date('2027-01-10T05:00:00Z'),
  actorId: 'u1',
  actorRole: 'admin' as const,
  summary: 'Moved.',
}
const otherBlock = (id: string, start: string, end: string): Row => ({
  id, aircraft_id: 'a1', related_booking_id: 'b2', block_type: 'customer_booking', status: 'active', start_time: start, end_time: end,
})
const activeIds = (blocks: Row[]) => blocks.filter((b) => b.status === 'active').map((b) => b.id)

test('approval is needed under 12 hours, not at exactly 12 hours', () => {
  assert.equal(needsRescheduleApproval(booking.scheduled_start, new Date('2027-01-09T09:00:00Z')), false)
  assert.equal(needsRescheduleApproval(booking.scheduled_start, new Date('2027-01-09T09:00:01Z')), true)
})

test('form times are read as Sydney time', () => {
  const { start, end } = resolveRescheduleWindow({ startDate: '2027-01-10', startTime: '13:00', returnTime: '16:00' }, booking, before)
  assert.equal(start.toISOString(), '2027-01-10T02:00:00.000Z')
  assert.equal(end.toISOString(), '2027-01-10T05:00:00.000Z')
})

test('past, reversed, unchanged and incomplete times are refused', () => {
  const at = (startTime: string, returnTime: string, now = before) => () =>
    resolveRescheduleWindow({ startDate: '2027-01-10', startTime, returnTime }, booking, now)
  assert.throws(at('01:00', '03:00'), RescheduleError)
  assert.throws(at('13:00', '12:00'), RescheduleError)
  assert.throws(at('08:00', '10:00'), RescheduleError)
  assert.throws(at('13:00', ''), RescheduleError)
})

test('a flight that has already left can be extended but not moved to a past start', () => {
  const midFlight = new Date('2027-01-09T22:00:00Z')
  const { end } = resolveRescheduleWindow({ startDate: '2027-01-10', startTime: '08:00', returnTime: '14:00' }, booking, midFlight)
  assert.equal(end.toISOString(), '2027-01-10T03:00:00.000Z')
  assert.throws(
    () => resolveRescheduleWindow({ startDate: '2027-01-10', startTime: '08:30', returnTime: '14:00' }, booking, midFlight),
    RescheduleError,
  )
})

test('moving a flight swaps the reserved slot and updates hours and estimate', async () => {
  const db = setup()
  await applyRentalReschedule(fakeDb(db), { booking, ...move })
  assert.equal(db.bookings[0].scheduled_start, '2027-01-10T02:00:00.000Z')
  assert.equal(db.bookings[0].estimated_hours, 3)
  assert.equal(db.bookings[0].estimated_amount, 900)
  assert.equal(db.schedule_blocks.find((b) => b.id === 'old')!.status, 'cancelled')
  // Main slot plus the 30-minute pre-flight buffer; no zero-length post buffer.
  assert.deepEqual(
    db.schedule_blocks.filter((b) => b.status === 'active').map((b) => b.block_type),
    ['customer_booking', 'buffer'],
  )
  assert.equal(db.booking_audit_events[0].old_value.scheduled_start, booking.scheduled_start)
})

test('a clash, including one only with the buffer, changes nothing', async () => {
  const db = setup([otherBlock('other', '2027-01-10T01:00:00Z', '2027-01-10T01:45:00Z')])
  await assert.rejects(applyRentalReschedule(fakeDb(db), { booking, ...move }), RescheduleError)
  assert.deepEqual(activeIds(db.schedule_blocks), ['old', 'other'])
  assert.equal(db.bookings[0].scheduled_start, booking.scheduled_start)
})

test('losing the slot to another booking mid-way keeps the original slot', async () => {
  const db = setup()
  const client = fakeDb(db, {
    afterInsert: (table) => {
      if (table === 'schedule_blocks') db.schedule_blocks.push(otherBlock('rival', '2027-01-10T03:00:00Z', '2027-01-10T04:00:00Z'))
    },
  })
  await assert.rejects(applyRentalReschedule(client, { booking, ...move }), RescheduleError)
  assert.deepEqual(activeIds(db.schedule_blocks), ['old', 'rival'])
})

test('a failed booking update restores the original slot', async () => {
  const db = setup()
  await assert.rejects(applyRentalReschedule(fakeDb(db, { failUpdate: 'bookings' }), { booking, ...move }), /Could not update/)
  assert.deepEqual(activeIds(db.schedule_blocks), ['old'])
})

test('a booking cancelled at the same moment does not get its slot back', async () => {
  const db = setup()
  db.bookings[0].status = 'cancelled'
  await assert.rejects(applyRentalReschedule(fakeDb(db), { booking, ...move }), RescheduleError)
  assert.deepEqual(activeIds(db.schedule_blocks), [])
})

test('checkouts and finished rentals cannot be moved here', async () => {
  for (const change of [{ booking_type: 'checkout' }, { status: 'completed' }, { status: 'cancellation_requested' }]) {
    await assert.rejects(applyRentalReschedule(fakeDb(setup()), { booking: { ...booking, ...change }, ...move }), RescheduleError)
  }
})

test('admin can move an overdue flight, which becomes confirmed again; a customer cannot', async () => {
  for (const status of ['awaiting_flight_record', 'flight_record_overdue']) {
    const db = setup()
    db.bookings[0].status = status
    const overdue = { ...booking, status }
    await assert.rejects(applyRentalReschedule(fakeDb(db), { booking: overdue, ...move, actorRole: 'customer' }), RescheduleError)
    await applyRentalReschedule(fakeDb(db), { booking: overdue, ...move })
    assert.equal(db.bookings[0].status, 'confirmed')
    assert.equal(db.booking_status_history[0].old_status, status)
    assert.equal(db.booking_status_history[0].new_status, 'confirmed')
  }
})

test('emails show both times and escape customer text', () => {
  const data = {
    bookingId: 'b1',
    bookingReference: 'OZ-1',
    customerName: 'Sam',
    customerEmail: 'sam@example.com',
    aircraft: 'VH-KZG',
    previousTime: formatRentalWindow(booking.scheduled_start, booking.scheduled_end),
    newTime: formatRentalWindow(move.start.toISOString(), move.end.toISOString()),
    reason: '<img src=x>',
  }
  assert.equal(data.previousTime, '10 Jan 2027, 8:00 AM – 10:00 AM (Sydney time)')
  const { html } = adminRentalRescheduleRequestEmail(data)
  assert.ok(html.includes(data.previousTime) && html.includes(data.newTime))
  assert.ok(html.includes('&lt;img') && !html.includes('<img src=x>'))
  assert.ok(html.includes('/admin/bookings/requests/b1'))
  assert.ok(adminRentalRescheduleRequestEmail({ ...data, reason: null }).html.includes('Not given'))
  assert.ok(rentalRescheduleRejectedEmail({ ...data, adminNote: 'Maintenance' }).html.includes('Maintenance'))
})
