import type { VercelRequest } from '@vercel/node';
import { houstonToday, showIsOpen, type CaptureMode, type TradeShow } from './leadSchema.js';
import { findShowByToken } from './showStore.js';

/**
 * Access control for the booth capture endpoint (/api/booth).
 *
 * Every show created in the admin gets two tokens of its own:
 *   - staff_token  -> the full form used by YuDeZign staff at the booth
 *   - kiosk_token  -> the QR kiosk a visitor fills in themselves (`self` mode)
 *
 * Staff open /booth?k=<token> once and it's kept on the device. Deliberately NOT
 * the admin password — booth staff would otherwise hold full CMS write access on
 * a phone that lives in an apron pocket at a trade show.
 *
 * The second guard matters more than the first: a token only works while its
 * show is switched on in the admin AND today (Houston) is one of its show days.
 * The rest of the year the endpoint answers 503, so there is nothing to find,
 * scrape or flood, and a leaked link stops mattering when the show ends.
 * A new show means new tokens, so nothing needs rotating by hand.
 */

export type BoothDenial =
  | { ok: false; status: 401; reason: string }
  | { ok: false; status: 403; reason: string }
  | { ok: false; status: 503; reason: string; show?: TradeShow };

export type BoothAuthResult =
  | { ok: true; mode: CaptureMode; show: TradeShow }
  | BoothDenial;

/** Days after end_date that queued staff leads may still upload. */
export const STAFF_UPLOAD_GRACE_DAYS = 3;

function showInGrace(show: TradeShow, now: Date = new Date()): boolean {
  if (!show.active) return false;
  const end = new Date(`${show.end_date}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() + STAFF_UPLOAD_GRACE_DAYS);
  const today = houstonToday(now);
  return today >= show.start_date && today <= end.toISOString().slice(0, 10);
}

function readToken(request: VercelRequest): string {
  const header = request.headers['x-booth-token'];
  if (typeof header === 'string') return header.trim();
  if (Array.isArray(header)) return (header[0] ?? '').trim();
  return '';
}

export async function authenticateBooth(request: VercelRequest): Promise<BoothAuthResult> {
  const presented = readToken(request);
  if (!presented) {
    return { ok: false, status: 401, reason: 'Missing booth link. Open the link from the admin again.' };
  }
  if (presented.length > 100) {
    return { ok: false, status: 403, reason: 'This booth link is not valid.' };
  }

  const match = await findShowByToken(presented);
  if (!match) {
    return { ok: false, status: 403, reason: 'This booth link is not valid.' };
  }

  // Staff phones may still be flushing an offline queue after the last day, so
  // staff uploads get a short grace period. The kiosk never does.
  const open =
    showIsOpen(match.show) ||
    (match.mode === 'staff' && request.method === 'POST' && showInGrace(match.show));

  if (!open) {
    const reason = !match.show.active
      ? `Lead capture for ${match.show.name} is switched off.`
      : `Lead capture for ${match.show.name} is open ${match.show.start_date} to ${match.show.end_date} only.`;
    return { ok: false, status: 503, reason, show: match.show };
  }

  return { ok: true, mode: match.mode, show: match.show };
}
