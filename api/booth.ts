import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateBooth } from './_lib/boothAuth.js';
import {
  boothShowInfo,
  collateralFor,
  KIOSK_ACK_PENDING,
  toStoredLead,
  validateSubmission,
  type Lead,
} from './_lib/leadSchema.js';
import { countLeads, getLead, MAX_LEADS, putLead } from './_lib/leadStore.js';
import { sendBoothAck } from './_lib/contactEmail.js';
import { clientIp, recordAttempt, retryAfter } from './_lib/rateLimit.js';
import { put } from '@vercel/blob';

/** Card photos are shrunk on the phone to ~1600px JPEG; this is a generous ceiling. */
const MAX_CARD_PHOTO_BYTES = 2_500_000;

/**
 * Trade-show booth capture. The /booth page is the only caller.
 *
 *   GET  /api/booth   -> which show this device's link belongs to (+ mode)
 *   POST /api/booth   -> store one lead (idempotent on lead_id)
 *   POST /api/booth?part=photo -> upload a business-card photo, returns its URL (staff only)
 *
 * Auth is the X-Booth-Token header: a per-show staff or kiosk token, valid only
 * while that show is switched on and running (see boothAuth.ts).
 *
 * Response codes the booth app relies on:
 *   200  stored (or already stored — a queued retry)
 *   400  this lead will never be accepted as sent; show `field` to the staffer
 *   401/403  the link is bad; stop and ask for a new one
 *   429  slow down (kiosk only); retry later
 *   503  show closed or storage not configured; keep the lead queued
 */

/** Kiosk submissions per IP per 10 minutes. Staff phones are not limited. */
const KIOSK_LIMIT = 20;
const KIOSK_WINDOW_MS = 10 * 60 * 1000;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  let auth;
  try {
    auth = await authenticateBooth(req);
  } catch (error) {
    console.error('booth: auth failed', error);
    return res.status(503).json({
      success: false,
      error: 'Lead capture is not configured yet. Your leads are kept on this device.',
    });
  }
  if (!auth.ok) {
    return res.status(auth.status).json({
      success: false,
      error: auth.reason,
      ...(auth.status === 503 && auth.show ? { show: boothShowInfo(auth.show) } : {}),
    });
  }

  const { show, mode } = auth;

  if (req.method === 'GET') {
    return res.status(200).json({ success: true, mode, show: boothShowInfo(show) });
  }

  // ---- POST ?part=photo: a business-card photo (staff only) ---------------
  if (req.query.part === 'photo') {
    if (mode !== 'staff') {
      return res.status(403).json({ success: false, error: 'Card photos are for staff capture only' });
    }
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const leadId = typeof b.lead_id === 'string' ? b.lead_id : '';
    const data = typeof b.data === 'string' ? b.data : '';
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(data);
    if (!/^[0-9a-f-]{36}$/i.test(leadId) || !match) {
      return res.status(400).json({ success: false, field: 'card_photo', error: 'Card photo could not be read' });
    }
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length > MAX_CARD_PHOTO_BYTES) {
      return res.status(400).json({ success: false, field: 'card_photo', error: 'Card photo is too large' });
    }
    try {
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const blob = await put(`booth/cards/${show.code}/${leadId}.${ext}`, bytes, {
        access: 'public',
        addRandomSuffix: true, // the URL is the only protection on a public photo
        contentType: `image/${match[1]}`,
      });
      return res.status(200).json({ success: true, url: blob.url });
    } catch (error) {
      console.error('booth: card photo upload failed', error);
      return res.status(503).json({ success: false, error: 'Could not upload the card photo right now' });
    }
  }

  // ---- POST: store a lead -------------------------------------------------
  const ip = clientIp(req);
  if (mode === 'self') {
    const wait = retryAfter(`booth:${ip}`, KIOSK_LIMIT);
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      return res.status(429).json({ success: false, error: 'Too many submissions. Please wait a moment.' });
    }
    recordAttempt(`booth:${ip}`, KIOSK_WINDOW_MS);
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  // The kiosk token can never claim staff mode, and the kiosk must tick consent.
  const forced = {
    ...body,
    capture_mode: mode,
    consent_email: mode === 'self' ? body.consent_email === true : body.consent_email,
  };

  let result = validateSubmission(forced, show);

  // A visitor at the kiosk never sees a rejection (the screen has already said
  // thank you), so a mistyped email is kept in the notes instead of failing
  // the whole lead.
  if (!result.ok && result.field === 'email' && mode === 'self' && typeof body.email === 'string' && body.email.trim()) {
    const typed = body.email.trim().slice(0, 254);
    const note = typeof body.scope_note === 'string' ? body.scope_note : '';
    result = validateSubmission(
      {
        ...forced,
        email: '',
        consent_email: false,
        phone_raw: (typeof body.phone_raw === 'string' && body.phone_raw.trim()) || `(email typed as: ${typed})`,
        scope_note: [note, `[Email as typed, did not look valid: ${typed}]`].filter(Boolean).join('\n'),
      },
      show
    );
  }
  if (!result.ok) {
    return res.status(400).json({ success: false, field: result.field, error: result.error });
  }

  // Honeypot: a hidden field only bots fill. Quarantined, never discarded.
  const honeypot = typeof body.website === 'string' && body.website.trim() !== '';

  try {
    const existing = await getLead(show.code, result.submission.lead_id);

    if (!existing && (await countLeads(show.code)) >= MAX_LEADS) {
      console.error(`booth: ${show.code} reached MAX_LEADS (${MAX_LEADS})`);
      return res.status(503).json({
        success: false,
        error: 'Lead storage for this show is full. Your leads are kept on this device; call the office.',
      });
    }

    const now = new Date().toISOString();
    let lead: Lead = toStoredLead(result.submission, existing?.received_at ?? now, show);

    if (existing) {
      // A queued retry: keep everything the server or the admin already owns.
      lead = {
        ...lead,
        ack_sent_at: existing.ack_sent_at,
        ack_error: existing.ack_error,
        disposition: existing.disposition,
        last_touch_at: existing.last_touch_at,
        touch_count: existing.touch_count,
        possible_duplicate_of: existing.possible_duplicate_of,
        notes_internal: existing.notes_internal || lead.notes_internal,
        spam_reason: existing.spam_reason,
      };
    } else if (honeypot) {
      lead.spam_reason = 'honeypot';
    }

    await putLead(lead);

    // Acknowledgement email: once per lead, only with consent, only if the show
    // has it switched on. A failed send is recorded, never fatal.
    //
    // Kiosk leads are NOT emailed automatically: the kiosk QR is public, so
    // anyone holding it could otherwise make us send branded mail to any
    // address. They wait for "Send guide email" in the admin.
    const wantsAck =
      show.ack_email && lead.consent_email && lead.email && !lead.ack_sent_at && !lead.spam_reason;
    if (wantsAck && mode === 'self' && !existing) {
      lead = { ...lead, ack_error: KIOSK_ACK_PENDING };
      await putLead(lead);
    }
    if (wantsAck && mode === 'staff') {
      try {
        const sent = await sendBoothAck({
          name: lead.name,
          email: lead.email,
          eventName: show.name,
          collateral: collateralFor(lead.segment),
        });
        if (sent === 'sent') {
          lead = { ...lead, ack_sent_at: new Date().toISOString(), ack_error: null };
        } else {
          lead = { ...lead, ack_error: 'SMTP not configured' };
        }
      } catch (error) {
        lead = { ...lead, ack_error: error instanceof Error ? error.message.slice(0, 300) : 'send failed' };
      }
      await putLead(lead);
    }

    return res.status(200).json({ success: true, lead_id: lead.lead_id, duplicate: Boolean(existing) });
  } catch (error) {
    console.error('booth: store failed', error);
    return res.status(503).json({
      success: false,
      error: 'Could not save right now. The lead is kept on this device and will retry.',
    });
  }
}
