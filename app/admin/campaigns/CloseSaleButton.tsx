'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import ConfirmModal from '@/components/ui/ConfirmModal'
import { endPromotionNow } from '@/app/actions/promotions'

/** Ends the running sale straight from its card. */
export default function CloseSaleButton({ id, title }: { id: string; title: string }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function close() {
    setError(null)
    startTransition(async () => {
      const res = await endPromotionNow(id)
      if (!res.ok) return setError(res.error)
      setOpen(false)
      router.refresh()
    })
  }

  return (
    <>
      <button
        type="button"
        onClick={() => { setError(null); setOpen(true) }}
        className="flex h-9 items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 text-sm font-semibold text-red-700 transition hover:bg-red-600 hover:text-white"
      >
        <span className="material-symbols-outlined text-[18px]">stop_circle</span>
        Close sale
      </button>
      <ConfirmModal
        open={open}
        variant="danger"
        isPending={isPending}
        title={`Close ${title}?`}
        description="The banner, sale page and offers disappear straight away. Customers who already bought keep their bonus hours and free checkout."
        confirmLabel="Close sale"
        onConfirm={close}
        onCancel={() => setOpen(false)}
      >
        {error ? <p className="mx-6 mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700" role="alert">{error}</p> : null}
      </ConfirmModal>
    </>
  )
}
