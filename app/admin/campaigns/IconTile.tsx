/**
 * Icon centred in a coloured tile. The centring sits on a wrapper because the
 * Material Symbols class sets its own display, which overrides flex utilities.
 */
export default function IconTile({ icon, className = '', iconClass = 'text-[24px]' }: { icon: string; className?: string; iconClass?: string }) {
  return (
    <span className={`flex shrink-0 items-center justify-center ${className}`} aria-hidden="true">
      <span className={`material-symbols-outlined leading-none ${iconClass}`}>{icon}</span>
    </span>
  )
}
