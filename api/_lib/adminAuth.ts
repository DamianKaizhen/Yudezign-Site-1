import type { VercelRequest } from '@vercel/node';
import { jwtVerify } from 'jose';
import { requireSecret } from './secrets.js';

/**
 * The one place the admin session is checked.
 *
 * There is no fallback signing secret: if JWT_SECRET is missing the key cannot be
 * built, every check fails and the admin panel is locked rather than open.
 */

export const ADMIN_COOKIE = 'admin_token';

/** Signing key for admin sessions. Throws when JWT_SECRET is not configured. */
export function adminJwtKey(): Uint8Array {
  return new TextEncoder().encode(requireSecret('JWT_SECRET'));
}

/**
 * True only for a live admin session token.
 *
 * The `authenticated` claim matters: sales-portal tokens can be signed with the
 * same secret (SALES_JWT_SECRET falls back to JWT_SECRET) but never carry it, so
 * a sales token pasted into the admin cookie is refused.
 */
export async function verifyAdminToken(token?: string): Promise<boolean> {
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, adminJwtKey(), { algorithms: ['HS256'] });
    return payload.authenticated === true;
  } catch (error) {
    console.error('Admin token verification failed:', error instanceof Error ? error.message : error);
    return false;
  }
}

export function isAdminRequest(request: VercelRequest): Promise<boolean> {
  return verifyAdminToken(request.cookies?.[ADMIN_COOKIE]);
}
