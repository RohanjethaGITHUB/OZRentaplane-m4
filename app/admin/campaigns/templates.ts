// Ready-made campaigns for the Australian calendar. All dates are Sydney calendar
// days ("YYYY-MM-DD"), and seasons are southern hemisphere. They only pre-fill the create form: nothing is saved
// until the admin presses the button, and every field can be changed.

export type CampaignTemplate = {
  id: string
  title: string
  icon: string
  /** Tailwind gradient for the icon tile and live card. */
  gradient: string
  /** Soft card background and border in the same colour family. */
  tint: string
  tagline: string
  /** First and last sale day in a given year. */
  window: (year: number) => [string, string]
  headline: string
  marqueeText: string
  pageDescription: string
}

/** Bonus hours pre-filled per package size (same as the Black Friday offer). */
export const DEFAULT_BONUS_BY_HOURS: Record<number, number> = { 10: 0, 25: 1, 50: 3, 100: 5 }

export const DEFAULT_TERMS = [
  'Applies to block time packages bought online during the sale.',
  'One free checkout flight per qualifying package.',
  'Bonus hours are added at purchase and used under the same package terms.',
  'Normal checkout requirements (licence, medical, photo ID and flight review) still apply.',
  'Landing fees on block time flights are charged per flight as usual.',
].join('\n')

// Calendar arithmetic on plain dates (UTC is only used so no timezone shifts them).
const day = (year: number, month: number, date: number) => new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10)

export function addDays(dayKey: string, days: number): string {
  const d = new Date(`${dayKey}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

const fixed = (fromMonth: number, fromDate: number, toMonth: number, toDate: number) =>
  (year: number): [string, string] => [day(year, fromMonth, fromDate), day(year, toMonth, toDate)]

/** Date of the nth given weekday (0 = Sunday) in a month. */
function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  return day(year, month, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7)
}

/** Easter Sunday (Gregorian calendar). */
function easterSunday(year: number): string {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const n = h + l - 7 * m + 114
  return day(year, Math.floor(n / 31), (n % 31) + 1)
}

/** Ten days up to Easter Monday. */
const easter = (year: number): [string, string] => [addDays(easterSunday(year), -9), addDays(easterSunday(year), 1)]

/** Australian Father's Day is the first Sunday of September. */
const fathersDay = (year: number): [string, string] => {
  const sunday = nthWeekday(year, 9, 0, 1)
  return [addDays(sunday, -10), sunday]
}

/** A week before Black Friday (day after the 4th Thursday of November) to Cyber Monday. */
const blackFriday = (year: number): [string, string] => {
  const friday = addDays(nthWeekday(year, 11, 4, 4), 1)
  return [addDays(friday, -7), addDays(friday, 3)]
}

function template(
  t: Omit<CampaignTemplate, 'headline' | 'marqueeText' | 'pageDescription'> & { opening: string },
): CampaignTemplate {
  const { opening, ...rest } = t
  return {
    ...rest,
    headline: 'Free checkout flight with every flight block',
    marqueeText: `${t.title.toUpperCase()} — Free checkout flight with every block time package · Bonus flight hours on bigger blocks · Limited time`,
    pageDescription: `${opening} You pay the normal block time price and get more flying: your checkout flight is included, and bigger blocks earn bonus flight hours.`,
  }
}

export const CAMPAIGN_TEMPLATES: CampaignTemplate[] = [
  template({ id: 'january', tint: 'from-violet-100 to-violet-50 border-violet-200', title: 'January Sale', icon: 'auto_awesome', gradient: 'from-[#3b2a78] to-[#6d4fc2]', tagline: 'Start the new year flying', window: fixed(1, 1, 1, 11), opening: 'Start the new year in the left seat.' }),
  template({ id: 'australia-day', tint: 'from-blue-100 to-blue-50 border-blue-200', title: 'Australia Day Sale', icon: 'public', gradient: 'from-[#0b3d91] to-[#1f6fd1]', tagline: 'Long weekend flying', window: fixed(1, 19, 1, 26), opening: 'Celebrate the Australia Day long weekend from the sky.' }),
  template({ id: 'easter', tint: 'from-pink-100 to-pink-50 border-pink-200', title: 'Easter Sale', icon: 'egg', gradient: 'from-[#7a3b69] to-[#b5639b]', tagline: 'Autumn skies over Sydney', window: easter, opening: 'Make the most of the Easter break.' }),
  template({ id: 'eofy', tint: 'from-teal-100 to-teal-50 border-teal-200', title: 'EOFY Sale', icon: 'savings', gradient: 'from-[#0b4f4a] to-[#14857a]', tagline: 'End of financial year', window: fixed(6, 15, 6, 30), opening: 'Wrap up the financial year with more flying.' }),
  template({ id: 'winter', tint: 'from-cyan-100 to-cyan-50 border-cyan-200', title: 'Winter Flying Sale', icon: 'ac_unit', gradient: 'from-[#164a63] to-[#2b86ab]', tagline: 'Crisp, smooth winter air', window: fixed(7, 1, 7, 14), opening: 'Make the most of clear Sydney winter skies.' }),
  template({ id: 'fathers-day', tint: 'from-orange-100 to-orange-50 border-orange-200', title: 'Father’s Day Sale', icon: 'redeem', gradient: 'from-[#4a2f1b] to-[#96622f]', tagline: 'For the pilot dad', window: fathersDay, opening: 'Give Dad more time in the air.' }),
  template({ id: 'spring', tint: 'from-green-100 to-green-50 border-green-200', title: 'Spring Sale', icon: 'local_florist', gradient: 'from-[#1f5c34] to-[#3f9a5b]', tagline: 'Back into the air', window: fixed(9, 15, 9, 30), opening: 'Spring is here, so get back into the air.' }),
  template({ id: 'black-friday', tint: 'from-amber-100 to-stone-50 border-amber-200', title: 'Black Friday Sale', icon: 'local_fire_department', gradient: 'from-[#111827] to-[#4b2e0f]', tagline: 'Through to Cyber Monday', window: blackFriday, opening: 'Our biggest offer of the year.' }),
  template({ id: 'end-of-year', tint: 'from-indigo-100 to-sky-50 border-indigo-200', title: 'End of Year Sale', icon: 'celebration', gradient: 'from-[#0f2547] to-[#2a5a96]', tagline: 'Summer and the holidays', window: fixed(12, 1, 12, 31), opening: 'Finish the year flying through the Aussie summer.' }),
]

/** The next time this template's window comes round (today: Sydney "YYYY-MM-DD"). */
export function templateWindow(t: CampaignTemplate, today: string): { startDay: string; endDay: string } {
  const year = Number(today.slice(0, 4))
  const current = t.window(year)
  const [startDay, endDay] = current[1] < today ? t.window(year + 1) : current
  return { startDay, endDay }
}

/** The template that is in season now, or comes up soonest. */
export function nextTemplate(today: string): CampaignTemplate {
  return [...CAMPAIGN_TEMPLATES].sort((a, b) => templateWindow(a, today).startDay.localeCompare(templateWindow(b, today).startDay))[0]
}
