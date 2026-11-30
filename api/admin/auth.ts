import type { VercelRequest, VercelResponse } from '@vercel/node';
import { SignJWT, jwtVerify } from 'jose';
import { ADMIN_COOKIE, adminJwtKey } from '../_lib/adminAuth.js';
import { clearAttempts, clientIp, recordAttempt, retryAfter } from '../_lib/rateLimit.js';
import { secretsMatch } from '../_lib/secrets.js';

interface AdminSession {
  authenticated: boolean;
  expiresAt: number;
}

// Wrong passwords allowed per caller before a pause.
const MAX_FAILED_LOGINS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function verifyAdminPassword(password: string): boolean {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    console.error('ADMIN_PASSWORD not configured');
    return false;
  }
  return secretsMatch(password, adminPassword);
}

async function createAdminToken(): Promise<string> {
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(adminJwtKey());
  return token;
}

async function verifyAdminSession(token: string): Promise<AdminSession | null> {
  try {
    const { payload } = await jwtVerify(token, adminJwtKey(), { algorithms: ['HS256'] });
    return {
      authenticated: payload.authenticated === true,
      expiresAt: (payload.exp || 0) * 1000,
    };
  } catch (error) {
    console.error('Token verification failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

export default async function handler(
  request: VercelRequest,
  response: VercelResponse
) {
  // CORS headers
  response.setHeader('Access-Control-Allow-Credentials', 'true');
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (request.method === 'OPTIONS') {
    return response.status(200).end();
  }

  try {
    // LOGIN - Verify password and create token
    if (request.method === 'POST') {
      const password: unknown = request.body?.password;

      if (typeof password !== 'string' || password.length === 0) {
        return response.status(400).json({ error: 'Password is required' });
      }

      const limitKey = `admin-login:${clientIp(request)}`;
      const wait = retryAfter(limitKey, MAX_FAILED_LOGINS);
      if (wait > 0) {
        response.setHeader('Retry-After', String(wait));
        return response.status(429).json({ error: 'Too many attempts. Please try again later.' });
      }

      if (!verifyAdminPassword(password)) {
        recordAttempt(limitKey, LOGIN_WINDOW_MS);
        return response.status(401).json({ error: 'Invalid password' });
      }
      clearAttempts(limitKey);

      // Create JWT token
      const token = await createAdminToken();

      // Set httpOnly cookie
      response.setHeader(
        'Set-Cookie',
        `${ADMIN_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=86400; SameSite=Strict; ${
          process.env.NODE_ENV === 'production' ? 'Secure;' : ''
        }`
      );

      return response.status(200).json({
        success: true,
        message: 'Authentication successful',
        expiresIn: '24h',
      });
    }

    // VERIFY - Check if current token is valid
    if (request.method === 'GET') {
      const token = request.cookies[ADMIN_COOKIE];

      if (!token) {
        return response.status(401).json({ authenticated: false });
      }

      const session = await verifyAdminSession(token);

      if (!session || !session.authenticated) {
        return response.status(401).json({ authenticated: false });
      }

      return response.status(200).json({
        authenticated: true,
        expiresAt: session.expiresAt,
      });
    }

    // Method not allowed
    return response.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    // Includes a missing JWT_SECRET: the cause goes to the log, not to the caller.
    console.error('Auth error:', error);
    return response.status(500).json({ error: 'Authentication failed' });
  }
}
