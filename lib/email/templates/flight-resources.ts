import { escapeHtml } from './base-template'
import { getAppUrl } from '../app-url'

/** Only a valid https link is used, so a typo in the setting never reaches customers. */
function getHangarAccessVideoUrl(): string | null {
  const raw = process.env.HANGAR_ACCESS_VIDEO_URL?.trim()
  if (!raw) return null
  try {
    return new URL(raw).protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}

/**
 * Hangar access video and flight documents for customer emails.
 *
 * PRIVATE: the video shows the hangar key box. Only include it for a cleared
 * pilot with a confirmed rental, or a customer whose checkout an admin has
 * confirmed. Never add it to admin emails or to requests nobody has reviewed;
 * use { includeVideo: false } there, since the documents are public. The video
 * is also left out until HANGAR_ACCESS_VIDEO_URL is set.
 */
export function flightResourcesHtml({ includeVideo = true }: { includeVideo?: boolean } = {}): string {
  const appUrl = getAppUrl().replace(/\/$/, '')
  const videoUrl = includeVideo ? getHangarAccessVideoUrl() : null
  const link = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:#1a4fd6;font-weight:600;">${escapeHtml(label)}</a>`

  const video = videoUrl
    ? `
      <div style="margin:20px 0 0;padding:16px;background-color:#fffbeb;border-left:4px solid #f59e0b;border-radius:4px;">
        <h4 style="margin:0 0 8px;color:#0f172a;font-size:14px;font-weight:600;">Hangar Key Access</h4>
        <p style="margin:0 0 8px;color:#475569;font-size:13px;line-height:1.6;">This short video shows where the key box is and how to open it.</p>
        <p style="margin:0 0 8px;font-size:14px;">${link(videoUrl, 'Watch the hangar access video')}</p>
        <p style="margin:0;color:#92400e;font-size:12px;line-height:1.6;">For your booking only. Please do not share this link.</p>
      </div>`
    : ''

  return `${video}
      <div style="margin:20px 0 24px;padding:16px;background-color:#f8fafc;border-left:4px solid #0284c7;border-radius:4px;">
        <h4 style="margin:0 0 8px;color:#0f172a;font-size:14px;font-weight:600;">Documents for Your Flight</h4>
        <ul style="margin:0;padding-left:20px;color:#475569;font-size:13px;line-height:1.8;">
          <li>${link(`${appUrl}/resources/VH-KZG-Weight-and-Balance.pdf`, 'VH-KZG Weight & Balance')}</li>
          <li>${link(`${appUrl}/resources/Cessna-172N-Checklist.pdf`, 'Cessna 172N Checklists')}</li>
          <li>${link(`${appUrl}/resources/POH-Cessna172N-1980.pdf`, "Cessna 172N Pilot's Operating Handbook")}</li>
          <li>${link(`${appUrl}/resources/Hangar-Facilities.pdf`, 'Hangar Facilities (photos)')}</li>
          <li>${link(`${appUrl}/resources`, 'All pilot resources')}</li>
        </ul>
      </div>`
}
