import { formatDateFromISO } from '@/lib/formatDateTime'
import SettleBlockTimeInvoiceButton from './SettleBlockTimeInvoiceButton'

export type AdminBlockTimeFlightInvoice = {
  id: string
  invoice_number: string
  booking_id: string | null
  block_time_purchase_id: string | null
  total: number
  status: string
  kind: 'usage' | 'overage' | 'landing_fee'
  created_at: string
  paid_at: string | null
  pdf_url: string | null
}

function aud(value: number): string {
  return value.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2 })
}

/** Unpaid block time overages and landing fees, with the control to settle them. Hidden when nothing is owed. */
export default function BlockTimeUnpaidInvoicesAlert({ invoices }: { invoices: AdminBlockTimeFlightInvoice[] }) {
  const unpaid = invoices.filter((invoice) => invoice.status === 'awaiting' && invoice.kind !== 'usage')
  if (unpaid.length === 0) return null

  return (
    <div className="mt-3 rounded-2xl border border-rose-300 bg-rose-50 p-5">
      <h4 className="text-[11px] uppercase tracking-widest font-semibold text-rose-700">Unpaid block time charges</h4>
      {unpaid.some((invoice) => invoice.kind === 'overage') ? (
        <p className="mt-1 text-[12px] text-rose-800 leading-relaxed">
          The customer cannot make new bookings, buy block time, or top up until the overage is settled. They can pay
          from their Block Time page.
        </p>
      ) : null}
      {unpaid.map((invoice) => (
        <div
          key={invoice.id}
          className="flex flex-col gap-2 border-b border-rose-200 py-3 last:border-b-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
        >
          <div>
            <p className="text-[13px] font-semibold text-[#152d5a]">
              {invoice.kind === 'overage' ? 'Extra flight hours' : 'Landing fees'} · {aud(invoice.total)}
            </p>
            <p className="mt-0.5 text-[12px] text-[#4b6390]">
              {invoice.invoice_number} · issued {formatDateFromISO(invoice.created_at)}
            </p>
          </div>
          <SettleBlockTimeInvoiceButton
            invoiceId={invoice.id}
            invoiceNumber={invoice.invoice_number}
            isOverage={invoice.kind === 'overage'}
          />
        </div>
      ))}
    </div>
  )
}
