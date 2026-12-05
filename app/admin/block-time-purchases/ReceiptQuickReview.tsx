'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import ModalPortal from '@/components/ModalPortal'
import DocumentViewerModal from '@/components/ui/DocumentViewerModal'
import { LoadingButtonContent } from '@/components/ui/Spinner'
import {
  adminApproveBlockTimeBankTransfer,
  getBlockTimeReceiptPreview,
} from '@/app/actions/block-time-bank-transfer'

type Preview = Awaited<ReturnType<typeof getBlockTimeReceiptPreview>>

function aud(n: number): string {
  return n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' })
}

function sydney(iso: string | null | undefined): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * "View receipt" button for a row on the Block Time Purchases list. Opens a
 * modal with the bank transfer receipt and, while it is pending review, a
 * button to approve it straight away (activates the package, or adds the
 * hours for a top-up). Reject / request a new receipt stay on the detail page.
 *
 * Mobile: bottom sheet; amount + reference pinned in the header, receipt
 * height capped, full-width actions pinned at the bottom.
 */
export default function ReceiptQuickReview({ submissionId }: { submissionId: string }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [loading, setLoading] = useState(false)
  const [approving, setApproving] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [approved, setApproved] = useState(false)
  // Full-size receipt opens in the in-app viewer, not a raw storage link.
  const [viewerOpen, setViewerOpen] = useState(false)

  const openModal = async (e: React.MouseEvent) => {
    // The row underneath is a link to the detail page — don't follow it.
    e.preventDefault()
    e.stopPropagation()
    setOpen(true)
    setError(null)
    setConfirming(false)
    setApproved(false)
    setLoading(true)
    try {
      setPreview(await getBlockTimeReceiptPreview(submissionId))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the receipt.')
    } finally {
      setLoading(false)
    }
  }

  const close = () => {
    if (approving) return
    setOpen(false)
    if (approved) router.refresh()
  }

  const approve = async () => {
    setError(null)
    setApproving(true)
    try {
      await adminApproveBlockTimeBankTransfer(submissionId)
      setApproved(true)
      setConfirming(false)
      router.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed.')
    } finally {
      setApproving(false)
    }
  }

  const isPending = preview?.status === 'pending_review' && !approved

  return (
    <>
      <button
        type="button"
        onClick={openModal}
        className="pointer-events-auto relative z-20 inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#1d4ed8]/30 bg-white px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-[#1d4ed8] shadow-sm transition-colors hover:bg-[#eff6ff]"
      >
        <span className="material-symbols-outlined text-[16px]">receipt_long</span>
        View receipt
      </button>

      {open ? (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[100] flex items-end justify-center bg-[#0f2747]/60 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur-[2px] sm:items-center sm:p-6"
            onClick={close}
            role="dialog"
            aria-modal="true"
            aria-label="Bank transfer receipt"
          >
            <div
              className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl sm:max-h-[90vh]"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header — always visible: who, how much, which reference */}
              <div className="shrink-0 border-b border-[#eef2f7] px-4 pb-3 pt-3 sm:px-5 sm:pt-4">
                <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-[#cbd5e1] sm:hidden" aria-hidden />
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-[#64748b] sm:text-[11px]">
                      {preview?.isTopup ? 'Top-up bank transfer' : 'Bank transfer receipt'}
                    </p>
                    <p className="mt-0.5 truncate text-[16px] font-semibold text-[#0f2747] sm:text-[17px]">
                      {preview ? preview.customerName : 'Loading…'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={close}
                    disabled={approving}
                    aria-label="Close"
                    className="-mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#64748b] hover:bg-[#f1f5f9] disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[20px]">close</span>
                  </button>
                </div>
                {preview ? (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-[20px] font-bold tabular-nums leading-none text-[#0f2747]">{aud(preview.amount)}</span>
                    <span className="rounded-md bg-[#f1f5f9] px-2 py-0.5 font-mono text-[12px] font-semibold text-[#334155]">
                      {preview.reference}
                    </span>
                  </div>
                ) : null}
              </div>

              {/* Body — scrolls */}
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 sm:space-y-4 sm:px-5 sm:py-4">
                <div className="overflow-hidden rounded-xl border border-[#e2e8f0] bg-[#f1f5f9]">
                  {loading ? (
                    <div className="flex h-56 items-center justify-center text-sm text-[#64748b] sm:h-72">Loading receipt…</div>
                  ) : preview?.signedUrl ? (
                    preview.isPdf ? (
                      <iframe src={preview.signedUrl} title="Bank transfer receipt" className="h-[42dvh] w-full bg-white sm:h-[52vh]" />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <button
                        type="button"
                        onClick={() => setViewerOpen(true)}
                        className="block w-full cursor-zoom-in"
                        aria-label="Open receipt full size"
                      >
                        <img
                          src={preview.signedUrl}
                          alt="Bank transfer receipt"
                          className="mx-auto max-h-[42dvh] w-full object-contain sm:max-h-[52vh]"
                        />
                      </button>
                    )
                  ) : !loading && preview ? (
                    <div className="flex h-40 items-center justify-center text-sm text-[#64748b]">Receipt file unavailable</div>
                  ) : null}
                </div>

                {preview?.signedUrl ? (
                  <button
                    type="button"
                    onClick={() => setViewerOpen(true)}
                    className="inline-flex items-center gap-1 text-[13px] font-semibold text-[#1d4ed8] hover:underline"
                  >
                    <span className="material-symbols-outlined text-[16px]">zoom_in</span>
                    View receipt full size
                  </button>
                ) : null}

                {preview ? (
                  <dl className="grid grid-cols-1 gap-y-1.5 rounded-xl bg-[#f8fafc] p-3 text-[13px] min-[380px]:grid-cols-2 min-[380px]:gap-x-4">
                    <div className="flex justify-between gap-3 min-[380px]:block">
                      <dt className="text-[#64748b]">{preview.isTopup ? 'Top-up' : 'Package'}</dt>
                      <dd className="text-right font-semibold text-[#0f2747] min-[380px]:text-left">
                        {preview.packageName} · {preview.isTopup ? '+' : ''}{preview.hours}h
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 min-[380px]:block">
                      <dt className="text-[#64748b]">Uploaded</dt>
                      <dd className="text-right font-semibold text-[#0f2747] min-[380px]:text-left">{sydney(preview.submittedAt)}</dd>
                    </div>
                  </dl>
                ) : null}

                {preview && !isPending && !approved ? (
                  <p className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc] px-3 py-2 text-[13px] text-[#475569]">
                    This receipt is <span className="font-semibold">{preview.status.replace(/_/g, ' ')}</span> — nothing to approve.
                    {preview.adminNote ? ` Note: ${preview.adminNote}` : ''}
                  </p>
                ) : null}

                {approved ? (
                  <p className="rounded-lg border border-[#86d39d] bg-[#ecfdf3] px-3 py-2 text-[13px] font-semibold text-[#166534]">
                    {preview?.isTopup
                      ? `Approved — ${preview.hours}h added to the package. The customer has been emailed.`
                      : 'Approved — the package is now active. The customer has been emailed.'}
                  </p>
                ) : null}

                {error ? (
                  <p className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[13px] font-medium text-[#b42318]">{error}</p>
                ) : null}
              </div>

              {/* Footer — pinned; full-width buttons on mobile */}
              <div className="shrink-0 space-y-2 border-t border-[#eef2f7] px-4 pb-3 pt-3 sm:flex sm:items-center sm:justify-between sm:space-y-0 sm:px-5 sm:py-4">
                {isPending ? (
                  confirming ? (
                    <div className="space-y-2 sm:order-2 sm:flex sm:items-center sm:gap-3 sm:space-y-0">
                      <p className="text-[12px] leading-snug text-[#475569] sm:max-w-[220px]">
                        Is {aud(preview!.amount)} with reference{' '}
                        <span className="font-mono font-semibold text-[#0f2747]">{preview!.reference}</span> in the bank account?
                      </p>
                      <div className="grid grid-cols-2 gap-2 sm:flex">
                        <button
                          type="button"
                          onClick={() => setConfirming(false)}
                          disabled={approving}
                          className="min-h-11 rounded-xl border border-[#cbd5e1] bg-white px-4 text-[12px] font-bold uppercase tracking-[0.08em] text-[#475569] disabled:opacity-60"
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          onClick={approve}
                          disabled={approving}
                          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-[#15803d] px-4 text-[12px] font-bold uppercase tracking-[0.08em] text-white hover:bg-[#166534] disabled:opacity-60"
                        >
                          <LoadingButtonContent loading={approving} loadingLabel={preview!.isTopup ? 'Adding…' : 'Activating…'}>
                            Yes, approve
                          </LoadingButtonContent>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirming(true)}
                      className="inline-flex min-h-12 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-[#15803d] px-4 text-[13px] font-bold text-white shadow-sm hover:bg-[#166534] sm:order-2 sm:w-auto sm:px-5 sm:text-[12px] sm:uppercase sm:tracking-[0.1em]"
                    >
                      <span className="material-symbols-outlined text-[18px]">check_circle</span>
                      {preview!.isTopup ? 'Approve & add hours' : 'Approve & activate'}
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={close}
                    className="min-h-11 w-full rounded-xl border border-[#cbd5e1] bg-white px-5 text-[12px] font-bold uppercase tracking-[0.1em] text-[#475569] hover:bg-[#f8fafc] sm:order-2 sm:w-auto"
                  >
                    Close
                  </button>
                )}

                {preview ? (
                  <Link
                    href={`/admin/block-time-purchases/${preview.purchaseId}`}
                    className="flex min-h-10 items-center justify-center gap-1 rounded-xl px-3 text-center text-[12px] font-semibold text-[#475569] hover:bg-[#f1f5f9] sm:order-1 sm:justify-start"
                  >
                    Full details · reject or request new receipt
                  </Link>
                ) : null}
              </div>
            </div>
          </div>
        </ModalPortal>
      ) : null}

      <DocumentViewerModal
        isOpen={viewerOpen && Boolean(preview?.signedUrl)}
        onClose={() => setViewerOpen(false)}
        files={
          preview?.signedUrl
            ? [{
                url: preview.signedUrl,
                name: 'Bank Transfer Receipt',
                mimeType: preview.isPdf ? 'application/pdf' : 'image/*',
              }]
            : []
        }
        title={preview ? `Receipt · ${preview.customerName}` : 'Bank Transfer Receipt'}
      />
    </>
  )
}
