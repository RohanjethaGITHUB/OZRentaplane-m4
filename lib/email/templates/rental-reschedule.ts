import { renderBaseTemplate } from './base-template'
import { getAppUrl } from '../app-url'

const appUrl = getAppUrl()

export type RentalRescheduleEmailData = {
  bookingId: string
  bookingReference: string
  customerName: string
  customerEmail: string
  customerPhone?: string | null
  aircraft: string
  previousTime: string
  newTime: string
  reason?: string | null
  adminNote?: string | null
}

type Email = { subject: string; html: string }

const customerBookingUrl = (id: string) => `${appUrl}/dashboard/bookings/${id}`
const adminBookingUrl = (id: string) => `${appUrl}/admin/bookings/requests/${id}`

// renderBaseTemplate escapes the headline, message and details, so customer
// text (name, reason) must stay in those fields and out of extraHtml.

export function rentalRescheduleRequestReceivedEmail(data: RentalRescheduleEmailData): Email {
  return {
    subject: `Reschedule Request Received (${data.bookingReference}) — OZ Rent A Plane`,
    html: renderBaseTemplate({
      headline: 'Reschedule Request Received',
      message: `Hi ${data.customerName}, we have received your request to change your flight time. Your current time stays booked until our team approves the new one. We will email you as soon as it is reviewed.`,
      details: [
        { label: 'Booking Reference', value: data.bookingReference },
        { label: 'Aircraft', value: data.aircraft },
        { label: 'Current Time', value: data.previousTime },
        { label: 'Requested Time', value: data.newTime },
        ...(data.reason ? [{ label: 'Your Reason', value: data.reason }] : []),
        { label: 'Status', value: 'Waiting for approval' },
      ],
      ctaLabel: 'View Booking',
      ctaUrl: customerBookingUrl(data.bookingId),
    }),
  }
}

export function adminRentalRescheduleRequestEmail(data: RentalRescheduleEmailData): Email {
  return {
    subject: `Action Needed: Reschedule Request from ${data.customerName} (${data.bookingReference})`,
    html: renderBaseTemplate({
      headline: 'Reschedule Request — Approval Needed',
      message: `${data.customerName} wants to change a flight that departs in less than 12 hours. Please approve or reject the new time.`,
      details: [
        { label: 'Customer', value: data.customerName },
        { label: 'Email', value: data.customerEmail },
        ...(data.customerPhone ? [{ label: 'Phone', value: data.customerPhone }] : []),
        { label: 'Booking Ref', value: data.bookingReference },
        { label: 'Aircraft', value: data.aircraft },
        { label: 'Previous Time', value: data.previousTime },
        { label: 'New Time Requested', value: data.newTime },
        { label: 'Reason', value: data.reason || 'Not given' },
      ],
      ctaLabel: 'Review Request',
      ctaUrl: adminBookingUrl(data.bookingId),
    }),
  }
}

export function rentalRescheduleApprovedEmail(data: RentalRescheduleEmailData): Email {
  return {
    subject: `Reschedule Approved (${data.bookingReference}) — OZ Rent A Plane`,
    html: renderBaseTemplate({
      headline: 'Your New Flight Time Is Confirmed',
      message: `Hi ${data.customerName}, your reschedule request has been approved. Your flight is now booked for the new time below.`,
      details: [
        { label: 'Booking Reference', value: data.bookingReference },
        { label: 'Aircraft', value: data.aircraft },
        { label: 'Confirmed Time', value: data.newTime },
        { label: 'Previous Time', value: data.previousTime },
        { label: 'Status', value: 'Confirmed' },
      ],
      ctaLabel: 'View Booking',
      ctaUrl: customerBookingUrl(data.bookingId),
    }),
  }
}

export function rentalRescheduleRejectedEmail(data: RentalRescheduleEmailData): Email {
  return {
    subject: `Reschedule Request Not Approved (${data.bookingReference}) — OZ Rent A Plane`,
    html: renderBaseTemplate({
      headline: 'Reschedule Request Not Approved',
      message: `Hi ${data.customerName}, we could not approve the new time you requested. Your original booking has not changed and is still confirmed for the time below.`,
      details: [
        { label: 'Booking Reference', value: data.bookingReference },
        { label: 'Aircraft', value: data.aircraft },
        { label: 'Your Flight Time', value: data.previousTime },
        { label: 'Time You Requested', value: data.newTime },
        ...(data.adminNote ? [{ label: 'Message From Our Team', value: data.adminNote }] : []),
      ],
      ctaLabel: 'View Booking',
      ctaUrl: customerBookingUrl(data.bookingId),
    }),
  }
}

export function rentalRescheduledByAdminEmail(data: RentalRescheduleEmailData): Email {
  return {
    subject: `Your Flight Time Has Changed (${data.bookingReference}) — OZ Rent A Plane`,
    html: renderBaseTemplate({
      headline: 'Your Flight Has Been Rescheduled',
      message: `Hi ${data.customerName}, our team has moved your flight to the new time below. If this does not suit you, please contact us.`,
      details: [
        { label: 'Booking Reference', value: data.bookingReference },
        { label: 'Aircraft', value: data.aircraft },
        { label: 'Confirmed Time', value: data.newTime },
        { label: 'Previous Time', value: data.previousTime },
        { label: 'Status', value: 'Confirmed' },
      ],
      ctaLabel: 'View Booking',
      ctaUrl: customerBookingUrl(data.bookingId),
    }),
  }
}
