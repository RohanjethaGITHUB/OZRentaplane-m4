import 'server-only'

import { createClient } from '@/lib/supabase/server'

/** The signed-in admin's user id, or null. */
export async function currentAdminId(): Promise<string | null> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return null
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  return profile?.role === 'admin' ? user.id : null
}
