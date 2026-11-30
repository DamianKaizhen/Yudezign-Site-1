import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SignJWT } from 'jose';

import { verifyAdminToken } from '../../api/_lib/adminAuth.ts';
import { parseDataLiteral } from '../../api/_lib/dataFile.ts';
import { lit } from '../../api/_lib/dataLiteral.ts';
import { clearAttempts, recordAttempt, retryAfter } from '../../api/_lib/rateLimit.ts';

const sign = (claims: Record<string, unknown>, secret: string) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));

describe('admin session', () => {
  it('accepts a token signed with JWT_SECRET that carries the admin claim', async () => {
    process.env.JWT_SECRET = 'unit-test-secret';
    assert.equal(await verifyAdminToken(await sign({ authenticated: true }, 'unit-test-secret')), true);
  });

  it('refuses a token signed with the same secret but without the admin claim (a sales token)', async () => {
    process.env.JWT_SECRET = 'unit-test-secret';
    assert.equal(await verifyAdminToken(await sign({ role: 'rep', v: 1 }, 'unit-test-secret')), false);
  });

  it('refuses a token signed with another secret, and a missing token', async () => {
    process.env.JWT_SECRET = 'unit-test-secret';
    assert.equal(await verifyAdminToken(await sign({ authenticated: true }, 'some-other-secret')), false);
    assert.equal(await verifyAdminToken(undefined), false);
  });

  it('locks everyone out when JWT_SECRET is not configured', async () => {
    const token = await sign({ authenticated: true }, 'unit-test-secret');
    delete process.env.JWT_SECRET;
    assert.equal(await verifyAdminToken(token), false);
  });
});

describe('data file literals', () => {
  it('round-trips hostile text through eval without running it', () => {
    const hostile = [
      "O'Brien",
      "a\\'; globalThis.__pwned = true; //",
      "x'}]; globalThis.__pwned = true; [{y:'",
      'line one\nline two\r\n"quoted" \\ backslash',
      'separators   and  ',
      '${process.env.JWT_SECRET}',
    ];
    for (const value of hostile) {
      const parsed = (0, eval)(`[{ name: ${lit(value)} }]`) as Array<{ name: string }>;
      assert.equal(parsed[0].name, value);
    }
    assert.equal((globalThis as Record<string, unknown>).__pwned, undefined);
  });

  it('reads a stored literal as data: quotes, bare keys, trailing commas, escapes', () => {
    const stored = `[
  {
    id: 'msg_1',
    name: 'Pat O\\'Neil',
    message: 'Line one\\nLine two with a \\\\ backslash',
    attachments: ['https://x.public.blob.vercel-storage.com/a.pdf'],
    inStock: true,
    order: 3,
  },
  { id: "vis_2", name: "Quoted \\"twice\\"", finishes: [], },
]`;
    const parsed = parseDataLiteral<Array<Record<string, unknown>>>(stored);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].name, "Pat O'Neil");
    assert.equal(parsed[0].message, 'Line one\nLine two with a \\ backslash');
    assert.equal(parsed[0].order, 3);
    assert.equal(parsed[1].name, 'Quoted "twice"');
  });

  it('refuses code instead of running it', () => {
    for (const source of [
      "[{ name: (globalThis.__pwned = true, 'x') }]",
      '[{ name: process.env.JWT_SECRET }]',
      '[(() => { globalThis.__pwned = true; })()]',
      "[{ name: `${globalThis.__pwned = true}` }]",
    ]) {
      assert.throws(() => parseDataLiteral(source));
    }
    assert.equal((globalThis as Record<string, unknown>).__pwned, undefined);
  });

  it('turns non-strings into strings', () => {
    assert.equal(lit(undefined), '""');
    assert.equal(lit(42), '"42"');
  });
});

/** Just enough of a Vercel request/response pair to drive a handler. */
function call(
  handler: (req: never, res: never) => unknown,
  req: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const out = { status: 200, body: {} as Record<string, unknown>, headers: {} as Record<string, string> };
    const res = {
      setHeader: (name: string, value: string) => {
        out.headers[name.toLowerCase()] = value;
        return res;
      },
      status: (code: number) => {
        out.status = code;
        return res;
      },
      json: (body: Record<string, unknown>) => {
        out.body = body;
        resolve(out);
        return res;
      },
      end: () => {
        resolve(out);
        return res;
      },
    };
    Promise.resolve(handler({ headers: {}, cookies: {}, query: {}, ...req } as never, res as never)).catch(reject);
  });
}

describe('upload endpoint', () => {
  it('refuses to write into the repo without an admin session', async () => {
    process.env.JWT_SECRET = 'unit-test-secret';
    const { default: upload } = await import('../../api/upload-attachment.ts');
    const anonymous = await call(upload, { method: 'POST', query: { filename: 'a.png', folder: 'portfolio' } });
    assert.equal(anonymous.status, 401);

    const salesToken = await sign({ role: 'manager', v: 1 }, 'unit-test-secret');
    const sales = await call(upload, {
      method: 'POST',
      query: { filename: 'a.png', folder: 'portfolio' },
      cookies: { admin_token: salesToken },
    });
    assert.equal(sales.status, 401);

    const unknown = await call(upload, { method: 'POST', query: { filename: 'a.png', folder: '../src' } });
    assert.equal(unknown.status, 400);
  });
});

describe('admin login', () => {
  it('pauses a caller after five wrong passwords and never reveals why it failed', async () => {
    process.env.JWT_SECRET = 'unit-test-secret';
    process.env.ADMIN_PASSWORD = 'correct horse';
    const { default: auth } = await import('../../api/admin/auth.ts');
    const from = (ip: string, password: unknown) =>
      call(auth, { method: 'POST', headers: { 'x-forwarded-for': ip }, body: { password } });

    for (let i = 0; i < 5; i += 1) {
      assert.equal((await from('203.0.113.9', 'wrong')).status, 401);
    }
    const blocked = await from('203.0.113.9', 'correct horse');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['retry-after']) > 0);

    // Another caller is unaffected and can sign in.
    const ok = await from('203.0.113.10', 'correct horse');
    assert.equal(ok.status, 200);
    assert.match(ok.headers['set-cookie'], /^admin_token=.+HttpOnly/);

    assert.equal((await from('203.0.113.11', { $ne: '' })).status, 400);
  });

  it('fails shut, without detail, when JWT_SECRET is missing', async () => {
    delete process.env.JWT_SECRET;
    process.env.ADMIN_PASSWORD = 'correct horse';
    const { default: auth } = await import('../../api/admin/auth.ts');
    const result = await call(auth, {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.12' },
      body: { password: 'correct horse' },
    });
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: 'Authentication failed' });
    assert.equal(result.headers['set-cookie'], undefined);
  });
});

describe('attempt limiter', () => {
  it('blocks after the limit and clears on success', () => {
    const key = `test:${Math.random()}`;
    for (let i = 0; i < 5; i += 1) {
      assert.equal(retryAfter(key, 5), 0);
      recordAttempt(key, 60_000);
    }
    assert.ok(retryAfter(key, 5) > 0);
    clearAttempts(key);
    assert.equal(retryAfter(key, 5), 0);
  });
});
