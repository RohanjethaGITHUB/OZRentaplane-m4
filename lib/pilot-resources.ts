/**
 * Documents shown on both the public /resources page and the customer
 * portal /dashboard/resources page. Add new documents here only.
 * Files live in public/resources.
 */
export type PilotResource = {
  title: string
  description: string
  href: string
  /** Defaults to a PDF document. */
  kind?: 'photo'
}

export const PILOT_RESOURCES: PilotResource[] = [
  {
    title: 'VH-KZG Weight & Balance',
    description: 'Load data sheet and loading system for our Cessna 172N, VH-KZG, including empty weight, arm and centre of gravity envelope.',
    href: '/resources/VH-KZG-Weight-and-Balance.pdf',
  },
  {
    title: "Cessna 172N Pilot's Operating Handbook",
    description: "Download the Pilot's Operating Handbook for the Cessna 172N Skyhawk.",
    href: '/resources/POH-Cessna172N-1980.pdf',
  },
  {
    title: 'Cessna 172N Checklists',
    description: 'Normal, emergency and abnormal checklists for the Cessna 172N, from preflight to shutdown, including V speeds.',
    href: '/resources/Cessna-172N-Checklist.pdf',
  },
  {
    title: 'Cessna 172 Quick Checklist (A4)',
    description: 'Three-page A4 preflight, normal and emergency checklist for the Cessna 172 L/M/P models.',
    href: '/resources/Cessna-172-Quick-Checklist-A4.pdf',
  },
  {
    title: 'Cessna 172 Passenger Briefing Card',
    description: 'Passenger briefing covering seat belts, seat adjustment, emergency exits, fire extinguisher and brace positions.',
    href: '/resources/Cessna-172-Passenger-Briefing.pdf',
  },
  {
    title: "Garmin aera 760 Pilot's Guide",
    description: "Download the Pilot's Guide for the Garmin aera 760 portable aviation navigator.",
    href: '/resources/Garmin.pdf',
  },
  {
    title: 'Flightcom 403mc Voice-Activated Intercom Manual',
    description: 'Download the installation and operating manual for the Flightcom Model 403mc voice-activated intercom.',
    href: '/resources/flightcom-403mc-intercom-user-manual.pdf',
  },
  {
    title: 'Bendix/King KMA 24 / 24H Audio Control Guide',
    description: "Download the pilot's guide and operating specifications for the Bendix/King KMA 24 and KMA 24H audio control systems.",
    href: '/resources/KMA24_audio_panel.pdf',
  },
  {
    title: 'Hangar Facilities',
    description: 'A look inside the hangar, including the desk, printer and seating area.',
    href: '/resources/Hangar-Facilities.jpg',
    kind: 'photo',
  },
  {
    title: 'Hangar Water Fridge',
    description: 'The fridge with bottled water, located next to the desk in the hangar.',
    href: '/resources/Hangar-Water-Fridge.jpg',
    kind: 'photo',
  },
]
