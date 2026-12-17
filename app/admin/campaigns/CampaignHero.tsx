import Link from 'next/link'
import IconTile from './IconTile'

/** Page header: back link, title and the page's main action. */
export default function CampaignHero({
  title,
  subtitle,
  back,
  children,
}: {
  title: string
  subtitle: string
  back?: boolean
  children?: React.ReactNode
}) {
  return (
    <header className="mx-auto max-w-[1400px] px-4 pt-8 sm:px-6 md:px-10">
      {back ? (
        <Link href="/admin/campaigns" className="mb-4 inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-[#3d5a80] shadow-sm hover:text-[#0C2340]">
          <span className="material-symbols-outlined text-[18px]">arrow_back</span>
          All campaigns
        </Link>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-5">
        <div className="flex items-center gap-4">
          <IconTile icon="campaign" iconClass="text-[30px]" className="h-14 w-14 rounded-2xl bg-gradient-to-br from-[#2563eb] to-[#4f46e5] text-white shadow-lg shadow-blue-500/25" />
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-[#0C2340] md:text-3xl">{title}</h1>
            <p className="mt-1 text-sm text-[#5b6b86]">{subtitle}</p>
          </div>
        </div>
        {children}
      </div>
    </header>
  )
}
