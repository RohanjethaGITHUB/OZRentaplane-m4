/** Shared page backdrop: a light base with soft blue, violet and gold washes. */
export default function CampaignSurface({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen overflow-hidden bg-gradient-to-br from-[#eef4ff] via-[#f6f4ff] to-[#fff8ec]">
      <div className="pointer-events-none absolute -left-40 -top-40 h-[480px] w-[480px] rounded-full bg-[#60a5fa]/25 blur-[110px]" />
      <div className="pointer-events-none absolute -right-40 top-64 h-[460px] w-[460px] rounded-full bg-[#a78bfa]/20 blur-[120px]" />
      <div className="pointer-events-none absolute bottom-0 left-1/4 h-[420px] w-[520px] rounded-full bg-[#fbbf24]/15 blur-[120px]" />
      <div className="relative">{children}</div>
    </div>
  )
}
