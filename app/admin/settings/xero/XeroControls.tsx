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
      {configured ? (
        <a href="/api/xero/connect" className={`${btn} bg-[#13B5EA] text-white hover:bg-[#0fa3d4]`}>
          {connected ? 'Reconnect Xero' : 'Connect to Xero'}
        </a>
      ) : (
        <span className="text-sm text-amber-700">Add XERO_CLIENT_ID and XERO_CLIENT_SECRET first.</span>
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
                      ? 'Integration is switched off; nothing synced.'
                      : `Checked ${stats.checked ?? 0} invoice(s), auto-approved ${stats.auto_approved ?? 0}, flagged ${stats.needs_review ?? 0}, errors ${stats.errors ?? 0}.`,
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
              if (!confirm('Disconnect Xero? Auto-approval stops; manual approval keeps working.')) return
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
  const label = 'block text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1'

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
      <div className="space-y-3">
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4"
            checked={form.enabled}
            disabled={!connected && !form.enabled}
            onChange={(e) => set('enabled', e.target.checked)}
          />
          <span>
            <span className="block text-sm font-semibold text-[#0C2340]">Send bank transfers to Xero</span>
            <span className="block text-sm text-[#3d5a80]">
              When a customer uploads a receipt, a matching invoice is created in Xero. Off = nothing is sent to Xero
              (everything works as before).
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3">
          <input type="checkbox" className="mt-1 h-4 w-4" checked={form.autoApprove} onChange={(e) => set('autoApprove', e.target.checked)} />
          <span>
            <span className="block text-sm font-semibold text-[#0C2340]">Approve automatically when Xero shows it paid</span>
            <span className="block text-sm text-[#3d5a80]">
              Only when the full, exact amount is reconciled in Xero and the customer has uploaded a receipt. Off = it is
              marked &quot;Paid in Xero&quot; for you to approve. Manual approval always works either way.
            </span>
          </span>
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <div>
          <label className={label}>Income account code</label>
          <input className={input} value={form.accountCode} onChange={(e) => set('accountCode', e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">JAM Aviation: 200 (Rental Income)</p>
        </div>
        <div>
          <label className={label}>Tax type</label>
          <input className={input} value={form.taxType} onChange={(e) => set('taxType', e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">OUTPUT = GST on Income</p>
        </div>
        <div>
          <label className={label}>Invoice due after (days)</label>
          <input type="number" min={0} max={60} className={input} value={form.invoiceDueDays} onChange={(e) => set('invoiceDueDays', Number(e.target.value))} />
        </div>
        <div>
          <label className={label}>Alert if approved but unpaid after (business days)</label>
          <input
            type="number"
            min={1}
            max={30}
            className={input}
            value={form.unpaidAlertBusinessDays}
            onChange={(e) => set('unpaidAlertBusinessDays', Number(e.target.value))}
          />
        </div>
        <div className="sm:col-span-2">
          <label className={label}>Extra alert email (optional)</label>
          <input type="email" className={input} value={form.alertEmail} placeholder="Alerts always go to the admin emails; add one more here" onChange={(e) => set('alertEmail', e.target.value)} />
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className={`${btn} bg-[#0C2340] text-white hover:bg-[#15335c]`}>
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
