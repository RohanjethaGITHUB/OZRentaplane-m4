/** Gold strip on a package card showing what the live sale adds. */
export default function CampaignOfferNote({
  name,
  offer,
}: {
  name: string
  offer?: { bonusHours: number; freeCheckout: boolean }
}) {
  if (!offer) return null
  const parts = [
    offer.bonusHours > 0 ? `+${offer.bonusHours} bonus ${offer.bonusHours === 1 ? 'hour' : 'hours'}` : null,
    offer.freeCheckout ? 'Free checkout flight' : null,
  ].filter(Boolean)
  return (
    <div className="my-3 rounded-xl border border-[#f2a93b]/50 bg-[#ffcf5c] px-3 py-2 text-center text-[#0f2547]">
      <p className="text-[10px] font-extrabold uppercase tracking-[0.16em]">{name}</p>
      <p className="mt-0.5 text-[13px] font-bold leading-snug">{parts.join(' · ')}</p>
    </div>
  )
}
