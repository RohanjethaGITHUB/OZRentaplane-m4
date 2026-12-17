import { redirect } from 'next/navigation'

// Old campaign link (shared in emails and ads). /sale shows whatever is live.
export default function BlackFridayRedirect() {
  redirect('/sale')
}
