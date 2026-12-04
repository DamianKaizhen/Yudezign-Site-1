import { BlobNotFoundError, del, head, list, put } from '@vercel/blob';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { Lead } from './leadSchema.js';

/**
 * Durable storage for trade-show leads: one encrypted JSON blob per lead.
 *
 *   booth/leads/<EVENT_CODE>/<lead_id>.json   AES-256-GCM ciphertext, deterministic pathname
 *
 * One folder per show, so a show's leads can be counted and listed on their own;
 * the admin master list reads every folder.
 *
 * WHY NOT contactStore.ts
 * -----------------------
 * The contact form persists by committing src/data/contactMessages.ts to git.
 * That works at ~10 messages/year and breaks at booth volume, three ways:
 *   1. commitContactMessages reads a file SHA then writes with no 409 retry, so
 *      two concurrent booth phones = one lead silently lost.
 *   2. One commit per lead against the deployed branch = a build storm.
 *   3. It eval()s a file that grows, and rewrites the whole thing per submit.
 * Do not add lead storage there, and do not create src/data/boothLeads.ts.
 *
 * IDEMPOTENCY — the property the whole offline queue rests on
 * ----------------------------------------------------------
 * The pathname is derived purely from lead_id, which the CLIENT generates when
 * capture starts, and writes use allowOverwrite. So retrying a queued lead
 * overwrites the same object rather than creating a second one. The booth app
 * can retry blindly and forever without ever producing a duplicate.
 *
 * ENCRYPTION IS NOT OPTIONAL
 * --------------------------
 * @vercel/blob v2 only supports access: 'public' (see CommonCreateBlobOptions —
 * "The only currently allowed value is `public`"). Blob URLs are unguessable but
 * they are not authenticated, so lead PII is encrypted at rest under
 * BOOTH_ENC_KEY. Card photos can't be (a browser has to render them) — they rely
 * on a random URL suffix and are deleted after transcription.
 */

const LEAD_PREFIX = 'booth/leads/';

/**
 * Blob reads go through the CDN, and the SDK default cache is ONE MONTH. A lead
 * edited in the admin panel would keep serving its old body for weeks. 60s is
 * the documented minimum.
 */
const LEAD_CACHE_MAX_AGE = 60;

/** Concurrent fetches when reading every lead back. Politeness, not a limit. */
const READ_CONCURRENCY = 12;

/** Runaway guard per show, so a flood can't quietly run up a storage bill. */
export const MAX_LEADS = Number(process.env.BOOTH_MAX_LEADS || 1500);

const ENVELOPE_VERSION = 1;

interface Envelope {
  v: number;
  iv: string;
  tag: string;
  ct: string;
}

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

function getKey(): Buffer {
  const raw = process.env.BOOTH_ENC_KEY;
  if (!raw) {
    throw new Error(
      'BOOTH_ENC_KEY is not set. Generate one with: openssl rand -base64 32'
    );
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(
      `BOOTH_ENC_KEY must decode to 32 bytes for AES-256 (got ${key.length}).`
    );
  }
  return key;
}

/**
 * Exported so the serialization can be exercised directly — by the verification
 * harness, and by any future re-key or offline-recovery utility that has to read
 * a blob body without going through the store.
 */
export function encrypt(plaintext: string): string {
  const iv = randomBytes(12); // 96-bit nonce, the GCM standard
  const cipher = createCipheriv('aes-256-gcm', getKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const envelope: Envelope = {
    v: ENVELOPE_VERSION,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
  return JSON.stringify(envelope);
}

export function decrypt(payload: string): string {
  const envelope = JSON.parse(payload) as Envelope;
  if (envelope.v !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported lead envelope version ${envelope.v}`);
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    getKey(),
    Buffer.from(envelope.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ct, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Read-only pass for the Drive drop (lead_engine.py on UFS-DAMIAN, see
 * LEADS-SPEC.md). Derived from BOOTH_ENC_KEY so there is no second secret to
 * set in Vercel: HMAC-SHA256(key, 'leads-drop-v1'), base64url. Knowing the pass
 * does not reveal the key.
 */
export function leadsSyncToken(): string {
  return createHmac('sha256', getKey()).update('leads-drop-v1').digest('base64url');
}

export function leadsSyncTokenMatches(presented: string): boolean {
  if (!presented || presented.length > 100) return false;
  let expected: string;
  try {
    expected = leadsSyncToken();
  } catch {
    return false;
  }
  const a = createHmac('sha256', 'cmp').update(presented).digest();
  const b = createHmac('sha256', 'cmp').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** True when BOOTH_ENC_KEY is present and the right length — for health checks. */
export function encryptionConfigured(): boolean {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a blob body past the CDN cache.
 *
 * Writes overwrite in place, and the CDN may keep serving the previous body for
 * up to cacheControlMaxAge (60s minimum). A read-modify-write on a stale copy
 * would silently undo an admin edit or re-send an ack email, so every read goes
 * to a unique URL.
 */
export async function fetchFresh(url: string): Promise<Response> {
  const sep = url.includes('?') ? '&' : '?';
  return fetch(`${url}${sep}fresh=${Date.now()}-${randomBytes(4).toString('hex')}`, {
    cache: 'no-store',
  });
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

export function leadPathname(eventCode: string, leadId: string): string {
  return `${LEAD_PREFIX}${eventCode}/${leadId}.json`;
}

/**
 * Write a lead. Overwrites any existing record with the same lead_id, which is
 * what makes a queued retry safe.
 */
export async function putLead(lead: Lead): Promise<{ url: string }> {
  const blob = await put(leadPathname(lead.event_code, lead.lead_id), encrypt(JSON.stringify(lead)), {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    cacheControlMaxAge: LEAD_CACHE_MAX_AGE,
  });
  return { url: blob.url };
}

/**
 * Fetch one lead by id. Returns null when it doesn't exist yet.
 *
 * Used on the submit path to detect a retry: if a record is already stored we
 * preserve its received_at and ack_sent_at, so a lead that uploads five times
 * still gets exactly one acknowledgment email.
 */
export async function getLead(eventCode: string, leadId: string): Promise<Lead | null> {
  let url: string;
  try {
    const meta = await head(leadPathname(eventCode, leadId));
    url = meta.url;
  } catch (error) {
    if (error instanceof BlobNotFoundError) return null;
    throw error;
  }

  const response = await fetchFresh(url);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Failed to read lead ${leadId}: HTTP ${response.status}`);
  }
  return JSON.parse(decrypt(await response.text())) as Lead;
}

/** Delete one lead (admin only — junk and test entries). */
export async function deleteLead(eventCode: string, leadId: string): Promise<void> {
  try {
    const meta = await head(leadPathname(eventCode, leadId));
    await del(meta.url);
  } catch (error) {
    if (error instanceof BlobNotFoundError) return;
    throw error;
  }
}

/** Every stored lead pathname, following pagination. */
async function listLeadPaths(eventCode?: string): Promise<{ pathname: string; url: string }[]> {
  const prefix = eventCode ? `${LEAD_PREFIX}${eventCode}/` : LEAD_PREFIX;
  const out: { pathname: string; url: string }[] = [];
  let cursor: string | undefined;

  do {
    const page = await list({ prefix, limit: 1000, cursor });
    for (const blob of page.blobs) {
      out.push({ pathname: blob.pathname, url: blob.url });
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  return out;
}

/** How many leads are stored (for one show, or all). Cheap — metadata only. */
export async function countLeads(eventCode?: string): Promise<number> {
  return (await listLeadPaths(eventCode)).length;
}

export interface ListLeadsResult {
  leads: Lead[];
  /** Blobs that could not be read or decrypted. Surfaced, never swallowed. */
  errors: { pathname: string; error: string }[];
}

/**
 * Read every lead back, newest first.
 *
 * Deliberately NOT backed by a leads-index.json maintained on write: that would
 * reintroduce exactly the read-modify-write race that makes contactStore unsafe.
 * A fan-out read of ~400 blobs takes a few seconds and only happens on export.
 */
export async function listLeads(eventCode?: string): Promise<ListLeadsResult> {
  const paths = await listLeadPaths(eventCode);
  const leads: Lead[] = [];
  const errors: { pathname: string; error: string }[] = [];

  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    const batch = paths.slice(i, i + READ_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async ({ url }) => {
        const response = await fetchFresh(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return JSON.parse(decrypt(await response.text())) as Lead;
      })
    );

    settled.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        leads.push(result.value);
      } else {
        errors.push({
          pathname: batch[index].pathname,
          error:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        });
      }
    });
  }

  leads.sort((a, b) => (a.received_at < b.received_at ? 1 : -1));
  return { leads, errors };
}
