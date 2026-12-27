import { redirect } from 'next/navigation'

// The Xero settings now live on the main Settings page. Keep this address
// working (old links, bookmarks, Xero sign-in return) and pass on any
// ?connected / ?error message.
export default function XeroSettingsRedirect({ searchParams }: { searchParams: Record<string, string | undefined> }) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(searchParams)) if (typeof value === 'string') query.set(key, value)
  const qs = query.toString()
  redirect(qs ? `/admin/settings?${qs}` : '/admin/settings')
}
