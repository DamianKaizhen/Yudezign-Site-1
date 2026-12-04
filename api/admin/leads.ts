import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAdminRequest } from '../_lib/adminAuth.js';
import { sendBoothAck } from '../_lib/contactEmail.js';
import {
  collateralFor,
  DISPOSITIONS,
  LEAD_CSV_FIELDS,
  validateShowInput,
  type Lead,
  type LeadDisposition,
} from '../_lib/leadSchema.js';
import {
  countLeads,
  deleteLead,
  encryptionConfigured,
  getLead,
  leadsSyncTokenMatches,
  listLeads,
  putLead,
} from '../_lib/leadStore.js';
import {
  createShow,
  listShows,
  ShowConflictError,
  updateShow,
} from '../_lib/showStore.js';

/**
 * Admin: trade shows and the master lead list. Admin cookie required throughout.
 *
 *   GET    ?resource=shows                     shows + lead counts + setup status
 *   POST   ?resource=shows                     create a show (tokens generated here)
 *   PUT    ?resource=shows&code=X              edit a show; {rotate_tokens:true} issues new links
 *   GET    ?resource=leads[&show=X]            master list (all shows, or one)
 *   GET    ?resource=leads[&show=X]&format=csv CSV download in LEAD_CSV_FIELDS order
 *   PUT    ?resource=leads                     {event_code, lead_id, disposition?, notes_internal?, log_touch?, clear_spam?, send_ack?}
 *   DELETE ?resource=leads&show=X&id=Y         remove a junk/test lead
 *
 * Exception: GET ?resource=leads with header X-Leads-Sync (the derived pass from
 * leadsSyncToken()) returns every lead, read-only, for the Drive drop.
 */

const SHOW_CODE_RE = /^[A-Z0-9][A-Z0-9-]{1,31}$/;

function q(req: VercelRequest, key: string): string {
  const v = req.query[key];
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] ?? '' : '';
}

/** CSV cell: quoted, and formula-leading values neutralised for Excel. */
function csvCell(value: unknown): string {
  let s: string;
  if (value === null || value === undefined) s = '';
  else if (Array.isArray(value)) s = value.join('; ');
  else s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const BOM = String.fromCharCode(0xfeff);

export function leadsToCsv(leads: Lead[]): string {
  const header = LEAD_CSV_FIELDS.join(',');
  const rows = leads.map((lead) => LEAD_CSV_FIELDS.map((f) => csvCell(lead[f])).join(','));
  // BOM so Excel opens UTF-8 names correctly.
  const CRLF = '\r\n';
  return BOM + [header, ...rows].join(CRLF) + CRLF;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');

  // The Drive drop (lead_engine.py) may only READ the master list, with the
  // derived sync pass in X-Leads-Sync. Everything else needs the admin cookie.
  const syncHeader = req.headers['x-leads-sync'];
  if (typeof syncHeader === 'string' && syncHeader) {
    if (req.method !== 'GET' || q(req, 'resource') !== 'leads' || !leadsSyncTokenMatches(syncHeader)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const { leads, errors } = await listLeads();
    return res.status(200).json({ success: true, data: leads, errors });
  }

  if (!(await isAdminRequest(req))) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  if (!encryptionConfigured()) {
    return res.status(503).json({
      success: false,
      setup_required: true,
      error:
        'BOOTH_ENC_KEY is not set in Vercel. Add it (openssl rand -base64 32), redeploy, then reload this page.',
    });
  }

  const resource = q(req, 'resource');

  try {
    // ---- Shows -------------------------------------------------------------
    if (resource === 'shows') {
      if (req.method === 'GET') {
        const shows = await listShows();
        const counts = await Promise.all(shows.map((s) => countLeads(s.code)));
        return res.status(200).json({
          success: true,
          data: shows.map((s, i) => ({ ...s, lead_count: counts[i] })),
          smtp_configured: Boolean(
            process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD
          ),
        });
      }

      if (req.method === 'POST' || req.method === 'PUT') {
        const parsed = validateShowInput(req.body);
        if (!parsed.ok) {
          return res.status(400).json({ success: false, field: parsed.field, error: parsed.error });
        }
        if (req.method === 'POST') {
          const show = await createShow(parsed.show);
          return res.status(200).json({ success: true, data: show });
        }
        const code = q(req, 'code').toUpperCase();
        if (!SHOW_CODE_RE.test(code)) {
          return res.status(400).json({ success: false, error: 'Show code is required' });
        }
        const rotate = (req.body as Record<string, unknown>)?.rotate_tokens === true;
        const show = await updateShow(code, { ...parsed.show, code }, rotate);
        if (!show) return res.status(404).json({ success: false, error: 'Show not found' });
        return res.status(200).json({ success: true, data: show });
      }

      return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    // ---- Leads -------------------------------------------------------------
    if (resource === 'leads') {
      if (req.method === 'GET') {
        const show = q(req, 'show').toUpperCase();
        if (show && !SHOW_CODE_RE.test(show)) {
          return res.status(400).json({ success: false, error: 'Bad show code' });
        }
        const { leads, errors } = await listLeads(show || undefined);

        if (q(req, 'format') === 'csv') {
          const stamp = new Date().toISOString().slice(0, 10);
          const name = `yudezign-leads-${show || 'all-shows'}-${stamp}.csv`;
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
          return res.status(200).send(leadsToCsv(leads));
        }
        return res.status(200).json({ success: true, data: leads, errors });
      }

      if (req.method === 'PUT') {
        const b = (req.body || {}) as Record<string, unknown>;
        const code = typeof b.event_code === 'string' ? b.event_code.toUpperCase() : '';
        const id = typeof b.lead_id === 'string' ? b.lead_id : '';
        if (!SHOW_CODE_RE.test(code) || !/^[0-9a-f-]{36}$/i.test(id)) {
          return res.status(400).json({ success: false, error: 'event_code and lead_id are required' });
        }
        const lead = await getLead(code, id);
        if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

        const next: Lead = { ...lead };
        if (typeof b.disposition === 'string') {
          if (!(DISPOSITIONS as readonly string[]).includes(b.disposition)) {
            return res.status(400).json({ success: false, error: 'Unknown status' });
          }
          next.disposition = b.disposition as LeadDisposition;
        }
        if (typeof b.notes_internal === 'string') {
          next.notes_internal = b.notes_internal.slice(0, 2000);
        }
        if (b.log_touch === true) {
          next.touch_count = (next.touch_count || 0) + 1;
          next.last_touch_at = new Date().toISOString();
        }
        if (b.clear_spam === true) {
          delete next.spam_reason;
        }
        if (b.send_ack === true) {
          if (!next.email || !next.consent_email) {
            return res.status(400).json({ success: false, error: 'This lead has no email or did not consent' });
          }
          try {
            const sent = await sendBoothAck({
              name: next.name,
              email: next.email,
              eventName: next.event_name,
              collateral: collateralFor(next.segment),
            });
            if (sent !== 'sent') {
              return res.status(503).json({ success: false, error: 'Email (SMTP) is not configured' });
            }
            next.ack_sent_at = new Date().toISOString();
            next.ack_error = null;
          } catch (error) {
            next.ack_error = error instanceof Error ? error.message.slice(0, 300) : 'send failed';
            await putLead(next);
            return res.status(502).json({ success: false, error: `Email failed: ${next.ack_error}`, data: next });
          }
        }
        await putLead(next);
        return res.status(200).json({ success: true, data: next });
      }

      if (req.method === 'DELETE') {
        const code = q(req, 'show').toUpperCase();
        const id = q(req, 'id');
        if (!SHOW_CODE_RE.test(code) || !/^[0-9a-f-]{36}$/i.test(id)) {
          return res.status(400).json({ success: false, error: 'show and id are required' });
        }
        await deleteLead(code, id);
        return res.status(200).json({ success: true });
      }

      return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    return res.status(400).json({ success: false, error: 'resource must be shows or leads' });
  } catch (error) {
    if (error instanceof ShowConflictError) {
      return res.status(409).json({ success: false, field: 'code', error: error.message });
    }
    console.error('admin/leads error:', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Internal server error',
    });
  }
}
