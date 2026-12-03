import { BlobNotFoundError, head, list, put } from '@vercel/blob';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { decrypt, encrypt, fetchFresh } from './leadStore.js';
import type { TradeShow, TradeShowInput } from './leadSchema.js';

/**
 * Trade shows: one encrypted JSON blob per show.
 *
 *   booth/shows/<CODE>.json   AES-256-GCM, same envelope and key as the leads
 *
 * Encrypted for the same reason the leads are: Blob URLs are public, and a show
 * record carries its two capture tokens. A handful of shows a year, so reading
 * them all back to match a token is cheap.
 */

const SHOW_PREFIX = 'booth/shows/';
const SHOW_CACHE_MAX_AGE = 60;

export function showPathname(code: string): string {
  return `${SHOW_PREFIX}${code}.json`;
}

/** 24 random bytes, URL-safe. Long enough to be unguessable, short enough for a QR. */
export function newToken(): string {
  return randomBytes(24).toString('base64url');
}

async function writeShow(show: TradeShow): Promise<void> {
  await put(showPathname(show.code), encrypt(JSON.stringify(show)), {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    cacheControlMaxAge: SHOW_CACHE_MAX_AGE,
  });
}

export async function getShow(code: string): Promise<TradeShow | null> {
  let url: string;
  try {
    url = (await head(showPathname(code))).url;
  } catch (error) {
    if (error instanceof BlobNotFoundError) return null;
    throw error;
  }
  const response = await fetchFresh(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to read show ${code}: HTTP ${response.status}`);
  return JSON.parse(decrypt(await response.text())) as TradeShow;
}

/** Every show, newest start date first. */
export async function listShows(): Promise<TradeShow[]> {
  const urls: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: SHOW_PREFIX, limit: 1000, cursor });
    for (const blob of page.blobs) urls.push(blob.url);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  const shows = await Promise.all(
    urls.map(async (url) => {
      const response = await fetchFresh(url);
      if (!response.ok) throw new Error(`Failed to read show: HTTP ${response.status}`);
      return JSON.parse(decrypt(await response.text())) as TradeShow;
    })
  );
  return shows.sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
}

export async function createShow(input: TradeShowInput): Promise<TradeShow> {
  if (await getShow(input.code)) {
    throw new ShowConflictError(`A show with code ${input.code} already exists`);
  }
  const now = new Date().toISOString();
  const show: TradeShow = {
    ...input,
    staff_token: newToken(),
    kiosk_token: newToken(),
    created_at: now,
    updated_at: now,
  };
  await writeShow(show);
  return show;
}

/**
 * Edit a show. The code is the key and cannot change (it is stamped on every
 * lead already captured). Tokens are kept unless `rotateTokens` is set.
 */
export async function updateShow(
  code: string,
  input: TradeShowInput,
  rotateTokens = false
): Promise<TradeShow | null> {
  const existing = await getShow(code);
  if (!existing) return null;
  const show: TradeShow = {
    ...existing,
    ...input,
    code: existing.code,
    staff_token: rotateTokens ? newToken() : existing.staff_token,
    kiosk_token: rotateTokens ? newToken() : existing.kiosk_token,
    updated_at: new Date().toISOString(),
  };
  await writeShow(show);
  return show;
}

export class ShowConflictError extends Error {}

function secretsMatch(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Find the show a booth token belongs to, and which mode it grants. */
export async function findShowByToken(
  token: string
): Promise<{ show: TradeShow; mode: 'staff' | 'self' } | null> {
  if (!token) return null;
  const shows = await listShows();
  let found: { show: TradeShow; mode: 'staff' | 'self' } | null = null;
  // Compare against every show without breaking early, so timing does not
  // reveal how far down the list a near-miss landed.
  for (const show of shows) {
    if (secretsMatch(token, show.staff_token)) found = found ?? { show, mode: 'staff' };
    if (secretsMatch(token, show.kiosk_token)) found = found ?? { show, mode: 'self' };
  }
  return found;
}
