'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import ConfirmModal from '@/components/ui/ConfirmModal'
import { deleteCampaign } from '@/app/actions/promotions'

/** Trash button on a campaign card. The server refuses campaigns that must be kept. */
export default function DeleteCampaignButton({ id, title }: { id: string; title: string }) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function remove() {
    setError(null)
    startTransition(async () => {
      const res = await deleteCampaign(id)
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
        aria-label={`Delete ${title}`}
        title="Delete campaign"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-red-200 bg-white text-red-600 transition hover:bg-red-50"
      >
        <span className="material-symbols-outlined text-[19px]">delete</span>
      </button>
      <ConfirmModal
        open={open}
        variant="danger"
        isPending={isPending}
        title={`Delete ${title}?`}
        description="It will be removed permanently."
        confirmLabel="Delete"
        onConfirm={remove}
        onCancel={() => setOpen(false)}
      >
        {error ? <p className="mx-6 mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700" role="alert">{error}</p> : null}
      </ConfirmModal>
    </>
  )
}
