'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  disconnectXeroAction,
  dismissXeroReview,
  retryXeroLink,
  saveXeroSettings,
  syncXeroNow,
  type XeroSettingsInput,
} from '@/app/actions/xero'
import InfoTip from '@/components/ui/InfoTip'
import Toggle from '@/components/ui/Toggle'
import { AUTO_CONFIRM_ETA } from '@/components/customer/BankTransferWaitNote'

const btn =
  'inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed'

export function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">{label}</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 min-w-0 truncate rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-[#0C2340]">
          {value}
        </code>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className={`${btn} border border-slate-200 bg-white text-[#0C2340] hover:bg-slate-50 px-3`}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  )
}

export function ConnectionButtons({ connected, configured }: { connected: boolean; configured: boolean }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [message, setMessage] = useState<string | null>(null)

  return (
    <div className="flex flex-wrap items-center gap-3">
      {configured && (
        <a href="/api/xero/connect" className={`${btn} bg-[#13B5EA] text-white hover:bg-[#0fa3d4]`}>
          {connected ? 'Reconnect Xero' : 'Connect to Xero'}
        </a>
      )}
      {connected && (
        <>
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              start(async () => {
                setMessage(null)
                try {
                  const stats = await syncXeroNow()
                  setMessage(
                    stats.skipped
                      ? 'Xero invoices are switched off, so nothing was checked.'
                      : `Checked ${stats.checked ?? 0} invoice(s): ${stats.auto_approved ?? 0} confirmed, ${stats.needs_review ?? 0} need review, ${stats.errors ?? 0} problem(s).`,
                  )
                  router.refresh()
                } catch (e) {
                  setMessage((e as Error).message)
                }
              })
            }
            className={`${btn} border border-slate-200 bg-white text-[#0C2340] hover:bg-slate-50`}
          >
            {pending ? 'Checking…' : 'Check Xero now'}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              if (!confirm('Disconnect Xero? Payments stop being confirmed automatically. Admins can still approve them by hand.')) return
              start(async () => {
                try {
                  await disconnectXeroAction()
                  router.refresh()
                } catch (e) {
                  setMessage((e as Error).message)
                }
              })
            }}
            className={`${btn} border border-red-200 bg-white text-red-700 hover:bg-red-50`}
          >
            Disconnect
          </button>
        </>
      )}
      {message && <p className="w-full text-sm text-[#3d5a80]">{message}</p>}
    </div>
  )
}

export function SettingsForm({ initial, connected }: { initial: XeroSettingsInput; connected: boolean }) {
  const router = useRouter()
  const [form, setForm] = useState<XeroSettingsInput>(initial)
  const [pending, start] = useTransition()
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const set = <K extends keyof XeroSettingsInput>(key: K, value: XeroSettingsInput[K]) => setForm((f) => ({ ...f, [key]: value }))

  const input = 'w-full rounded-md border border-slate-200 px-3 py-2 text-sm text-[#0C2340] focus:outline-none focus:ring-2 focus:ring-[#13B5EA]/40'
  const label = 'block text-xs font-semibold uppercase leading-snug tracking-wide text-[#3d5a80] mb-1.5'

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        start(async () => {
          setMessage(null)
          try {
            await saveXeroSettings(form)
            setMessage({ ok: true, text: 'Saved.' })
            router.refresh()
          } catch (err) {
            setMessage({ ok: false, text: (err as Error).message })
          }
        })
      }}
      className="space-y-6"
    >
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        <div className="flex items-start justify-between gap-3 p-4 sm:gap-6 sm:px-5">
          <div>
            <p className="text-sm font-semibold leading-snug text-[#0C2340]">
              Create Xero invoices for bank transfers
              <InfoTip title="Create Xero invoices">
                <span className="block">
                  When a customer uploads their bank transfer receipt, the website creates a matching invoice in Xero
                  with the customer&apos;s name, amount and payment reference.
                </span>
                <span className="block">
                  When the payment arrives, Xero matches it to that invoice automatically, and the website sees it.
                </span>
                <span className="block">
                  <strong>Off:</strong> nothing is sent to Xero. Admins check and approve bank transfers by hand, as before.
                </span>
              </InfoTip>
            </p>
            <p className="mt-0.5 text-sm text-[#3d5a80]">
              {form.enabled ? 'On: new bank transfer receipts go to Xero.' : 'Off: nothing is sent to Xero.'}
            </p>
            {!connected && !form.enabled && <p className="mt-1 text-xs text-amber-700">Connect Xero first.</p>}
          </div>
          <Toggle
            label="Create Xero invoices for bank transfers"
            checked={form.enabled}
            disabled={!connected && !form.enabled}
            onChange={(v) => set('enabled', v)}
          />
        </div>

        <div className="p-4 sm:px-5">
          <div className="flex items-start justify-between gap-3 sm:gap-6">
          <div>
            <p className="text-sm font-semibold leading-snug text-[#0C2340]">
              Confirm payments automatically
              <InfoTip title="Confirm payments automatically">
                <span className="block">
                  When the money is matched in Xero, the website confirms the booking or block time package for you, the
                  same as an admin clicking approve.
                </span>
                <span className="block">
                  It only does this when the <strong>full, exact amount</strong> is paid and the customer has uploaded a
                  receipt. Part payments, overpayments or changed amounts are sent to admins to review, by email.
                </span>
                <span className="block">
                  <strong>Off:</strong> paid invoices show as &quot;Paid, needs admin&quot; and an admin approves them.
                  Admins can always approve by hand either way. Nothing is ever refunded automatically.
                </span>
              </InfoTip>
            </p>
            <p className="mt-0.5 text-sm text-[#3d5a80]">
              {form.autoApprove
                ? 'On: fully paid bank transfers are confirmed without an admin.'
                : 'Off: an admin approves each payment.'}
            </p>
          </div>
          <Toggle label="Confirm payments automatically" checked={form.autoApprove} onChange={(v) => set('autoApprove', v)} />
          </div>
          {/* Below the row, not beside the switch, so it gets the full width on phones. */}
          {form.autoApprove && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-sky-100 bg-sky-50 px-3 py-2.5 text-xs leading-relaxed text-[#0C2340]">
              <span className="material-symbols-outlined mt-px shrink-0 text-[16px] text-[#0b8cc0]">schedule</span>
              <div className="min-w-0">
                <p>
                  <strong>How long it takes:</strong> usually within {AUTO_CONFIRM_ETA} of the customer paying. No one needs to
                  do anything.
                </p>
                <details className="mt-1">
                  <summary className="cursor-pointer font-semibold text-[#1a4fd6]">How it works</summary>
                  <p className="mt-1.5">
                    The payment comes into Xero through the bank feed, Xero matches it to the invoice automatically, and the
                    website confirms it within seconds.
                  </p>
                  <p className="mt-1.5">
                    If Xero can&apos;t match it by itself (for example the customer paid a different amount or left out the
                    reference), it waits for someone to match it in Xero and the admins are emailed if it needs a check.
                  </p>
                  <p className="mt-1.5">Customers are told the same timing when they upload their receipt.</p>
                </details>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-x-4 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label className={label}>
            Xero sales account
            <InfoTip title="Xero sales account">
              <span className="block">The account in Xero where these sales are recorded.</span>
              <span className="block">
                <strong>200</strong> is &quot;Rental Income&quot; in JAM Aviation&apos;s Xero.
              </span>
              <span className="block">
                Only change this if your accountant asks. If the code doesn&apos;t exist in Xero, invoices can&apos;t be
                created and show &quot;Not sent&quot; below.
              </span>
            </InfoTip>
          </label>
          <input className={input} value={form.accountCode} onChange={(e) => set('accountCode', e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">200 = Rental Income</p>
        </div>
        <div>
          <label className={label}>
            GST code
            <InfoTip title="GST code">
              <span className="block">How GST is shown on the Xero invoice.</span>
              <span className="block">
                <strong>OUTPUT</strong> = &quot;GST on Income&quot; (10%). Customer prices already include GST, so Xero
                only splits the GST out of the total. It doesn&apos;t add anything.
              </span>
              <span className="block">Only change this if your accountant asks.</span>
            </InfoTip>
          </label>
          <input className={input} value={form.taxType} onChange={(e) => set('taxType', e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">OUTPUT = GST on Income</p>
        </div>
        <div>
          <label className={label}>
            Invoice due in (days)
            <InfoTip title="Invoice due in">
              <span className="block">The due date put on the Xero invoice, counted from the day the receipt is uploaded.</span>
              <span className="block">
                It only affects when Xero shows the invoice as overdue. The website doesn&apos;t cancel anything.
              </span>
            </InfoTip>
          </label>
          <input type="number" min={0} max={60} className={input} value={form.invoiceDueDays} onChange={(e) => set('invoiceDueDays', Number(e.target.value))} />
        </div>
        <div>
          <label className={label}>
            Unpaid reminder after (business days)
            <InfoTip title="Unpaid reminder">
              <span className="block">
                If an admin approves a payment before the money shows as paid in Xero, the website keeps checking.
              </span>
              <span className="block">
                If it&apos;s still unpaid (or short) in Xero after this many business days, the admins get an email so
                they can follow up.
              </span>
            </InfoTip>
          </label>
          <input
            type="number"
            min={1}
            max={30}
            className={input}
            value={form.unpaidAlertBusinessDays}
            onChange={(e) => set('unpaidAlertBusinessDays', Number(e.target.value))}
          />
        </div>
        <div className="sm:col-span-2 lg:col-span-2">
          <label className={label}>
            Extra email for alerts (optional)
            <InfoTip title="Extra email for alerts">
              <span className="block">
                Emails about payments that need a person (part payments, overpayments, unpaid reminders, problems) always go
                to the admin emails.
              </span>
              <span className="block">Add one more address here if someone else should get them too, such as the accountant.</span>
            </InfoTip>
          </label>
          <input type="email" className={input} value={form.alertEmail} placeholder="e.g. accounts@yourcompany.com" onChange={(e) => set('alertEmail', e.target.value)} />
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:items-center">
        <button type="submit" disabled={pending} className={`${btn} w-full bg-[#0C2340] text-white hover:bg-[#15335c] sm:w-auto`}>
          {pending ? 'Saving…' : 'Save settings'}
        </button>
        {message && <span className={`text-sm ${message.ok ? 'text-emerald-700' : 'text-red-700'}`}>{message.text}</span>}
      </div>
    </form>
  )
}

export function LinkActions({ linkId, canRetry, canDismiss }: { linkId: string; canRetry: boolean; canDismiss: boolean }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  if (!canRetry && !canDismiss) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canRetry && (
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            start(async () => {
              setError(null)
              try {
                await retryXeroLink(linkId)
                router.refresh()
              } catch (e) {
                setError((e as Error).message)
              }
            })
          }
          className="text-xs font-semibold text-[#1a4fd6] hover:underline disabled:opacity-50"
        >
          {pending ? 'Working…' : 'Retry now'}
        </button>
      )}
      {canDismiss && (
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            if (!confirm('Mark this as handled? It will no longer be flagged.')) return
            start(async () => {
              setError(null)
              try {
                await dismissXeroReview(linkId)
                router.refresh()
              } catch (e) {
                setError((e as Error).message)
              }
            })
          }}
          className="text-xs font-semibold text-slate-600 hover:underline disabled:opacity-50"
        >
          Mark as handled
        </button>
      )}
      {error && <span className="text-xs text-red-700">{error}</span>}
    </div>
  )
}
