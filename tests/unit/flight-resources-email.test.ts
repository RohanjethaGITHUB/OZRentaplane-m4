import test from 'node:test'
import assert from 'node:assert/strict'

import { proxyBookingConfirmedEmail, rentalBookingConfirmedCustomerEmail, adminRentalBookingConfirmedEmail } from '../../lib/email/templates/booking'
import { checkoutConfirmedEmail, checkoutRequestReceivedEmail } from '../../lib/email/templates/checkout'
import { upcomingFlightReminderCustomerEmail } from '../../lib/email/templates/reminders'

const VIDEO = 'https://example.supabase.co/storage/v1/object/sign/private/video.mp4?token=abc'
const DOC = 'VH-KZG-Weight-and-Balance.pdf'

const booking = {
  customerName: 'Test Pilot', customerEmail: 'pilot@example.com', bookingReference: 'BK-1',
  aircraft: 'Cessna 172N (VH-KZG)', date: '1 Jan 2027', time: '10:00 am', bookingId: 'b1',
}
const reminder = (bookingType: string, includeFlightResources?: boolean) =>
  upcomingFlightReminderCustomerEmail({
    pilotName: 'Test Pilot', bookingRef: 'BK-1', aircraft: 'Cessna 172N', date: '1 Jan 2027', time: '10:00 am',
    hoursUntilFlight: 26, bookingId: 'b1', bookingType, includeFlightResources,
  }).html

test.beforeEach(() => { process.env.HANGAR_ACCESS_VIDEO_URL = VIDEO })

test('confirmed rental email and cleared reminder include the video and documents', () => {
  for (const html of [rentalBookingConfirmedCustomerEmail(booking).html, reminder('standard', true), proxyBookingConfirmedEmail({}, { includeFlightResources: true }).html]) {
    assert.ok(html.includes(VIDEO))
    assert.ok(html.includes(DOC))
  }
})

test('confirmed checkout email and reminder welcome the customer and include the video and documents', () => {
  const confirmed = checkoutConfirmedEmail({ customerName: 'Sam', time: 't', aircraft: 'a' }, { includeFlightResources: true }).html
  for (const html of [confirmed, reminder('checkout', true)]) {
    assert.ok(html.includes('welcome to OZ Rent A Plane'))
    assert.ok(html.includes(VIDEO))
    assert.ok(html.includes(DOC))
  }
})

test('an unreviewed checkout request gets the documents but not the video', () => {
  const { html } = checkoutRequestReceivedEmail({ customerName: 'Sam' })
  assert.ok(html.includes(DOC))
  assert.ok(!html.includes(VIDEO))
})

test('unconfirmed, uncleared and admin emails never include the video', () => {
  for (const html of [reminder('checkout', false), checkoutConfirmedEmail({ time: 't', aircraft: 'a' }).html, reminder('standard', false), reminder('standard'), proxyBookingConfirmedEmail({}).html, adminRentalBookingConfirmedEmail(booking).html]) {
    assert.ok(!html.includes(VIDEO))
    assert.ok(!html.includes(DOC))
  }
})

test('a missing or invalid link drops the video but keeps the documents', () => {
  for (const value of ['', 'not a link', 'http://example.com/v.mp4']) {
    process.env.HANGAR_ACCESS_VIDEO_URL = value
    const html = reminder('standard', true)
    assert.ok(!html.includes('Hangar Key Access'))
    assert.ok(html.includes(DOC))
  }
})
