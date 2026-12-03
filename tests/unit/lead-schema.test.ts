import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  effectiveCaptureTime,
  houstonToday,
  LEAD_CSV_FIELDS,
  normalizePhone,
  showDays,
  showIsOpen,
  toStoredLead,
  validateShowInput,
  validateSubmission,
  type Lead,
} from '../../api/_lib/leadSchema.ts';
import { decrypt, encrypt } from '../../api/_lib/leadStore.ts';
import { leadsToCsv } from '../../api/admin/leads.ts';

const SHOW = { code: 'HBE2026', name: 'Houston Builders Expo 2026', start_date: '2026-08-12', end_date: '2026-08-13' };

/**
 * Unit tests for the frozen lead contract.
 *
 * Run with:  npm run test:unit
 *
 * These cover the two things that lose leads if they're wrong: the validator
 * (which decides whether a booth capture is accepted at all) and the encryption
 * envelope (which decides whether a stored lead can ever be read back).
 */

function submission(overrides: Record<string, unknown> = {}) {
  return {
    lead_id: randomUUID(),
    name: 'Mike Alvarez',
    phone: '(713) 555-0100',
    segment: 'builder',
    interests: ['kitchen', 'closets'],
    timeline: 'now',
    ...overrides,
  };
}

describe('validateSubmission', () => {
  it('accepts a minimal capture: a name and a phone number', () => {
    const result = validateSubmission(submission());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.submission.name, 'Mike Alvarez');
    assert.equal(result.submission.phone, '+17135550100');
    assert.equal(result.submission.phone_raw, '(713) 555-0100');
  });

  it('rejects a capture with neither email nor phone', () => {
    const result = validateSubmission(submission({ phone: '', email: '' }));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.field, 'email');
  });

  it('rejects a missing name', () => {
    const result = validateSubmission(submission({ name: '   ' }));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.field, 'name');
  });

  it('rejects a non-uuid lead_id so idempotency can never be silently lost', () => {
    const result = validateSubmission(submission({ lead_id: 'lead-1' }));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.field, 'lead_id');
  });

  it('normalizes email casing and whitespace', () => {
    const result = validateSubmission(
      submission({ email: '  Mike@Example.COM  ', phone: '' })
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.submission.email, 'mike@example.com');
  });

  it('keeps an unparseable phone in phone_raw rather than discarding it', () => {
    const result = validateSubmission(submission({ phone: '713-555-010' }));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.submission.phone, '');
    assert.equal(result.submission.phone_raw, '713-555-010');
  });

  it('falls back on unknown enum values instead of 400ing a stale booth device', () => {
    // A phone running cached JS after a mid-show deploy must keep capturing.
    const result = validateSubmission(
      submission({ segment: 'architect', timeline: 'someday', source: 'tiktok' })
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.submission.segment, 'homeowner');
    assert.equal(result.submission.timeline, 'looking');
    assert.equal(result.submission.source, 'walked_by');
  });

  it('drops unknown interests but keeps the recognised ones', () => {
    const result = validateSubmission(
      submission({ interests: ['kitchen', 'hot_tub', 'glass'] })
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.submission.interests, ['kitchen', 'glass']);
  });

  it('implies email consent for staff capture and honours an explicit kiosk opt-out', () => {
    const staff = validateSubmission(submission({ capture_mode: 'staff' }));
    assert.equal(staff.ok && staff.submission.consent_email, true);

    const kiosk = validateSubmission(
      submission({ capture_mode: 'self', consent_email: false })
    );
    assert.equal(kiosk.ok && kiosk.submission.consent_email, false);
  });

  it('truncates an overlong scope note rather than rejecting the lead', () => {
    const result = validateSubmission(submission({ scope_note: 'x'.repeat(5000) }));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.submission.scope_note.length, 2000);
  });
});

describe('normalizePhone', () => {
  it('handles the formats a staffer actually types', () => {
    for (const input of [
      '7135550100',
      '(713) 555-0100',
      '713-555-0100',
      '+1 713 555 0100',
      '1 (713) 555-0100',
    ]) {
      assert.equal(normalizePhone(input), '+17135550100', `failed on ${input}`);
    }
  });

  it('returns empty for input that is not a US number', () => {
    assert.equal(normalizePhone('555-0100'), '');
    assert.equal(normalizePhone('ask at booth'), '');
    assert.equal(normalizePhone(''), '');
  });
});

describe('encryption envelope', () => {
  const KEY = 'A'.repeat(43) + '='; // 32 bytes once base64-decoded

  it('round-trips a lead body', () => {
    process.env.BOOTH_ENC_KEY = KEY;
    const body = JSON.stringify({ name: 'Mike Alvarez', phone: '+17135550100' });
    assert.equal(decrypt(encrypt(body)), body);
  });

  it('produces ciphertext that does not leak PII in the stored bytes', () => {
    process.env.BOOTH_ENC_KEY = KEY;
    const stored = encrypt(JSON.stringify({ name: 'Mike Alvarez' }));
    assert.ok(!stored.includes('Mike'));
    assert.ok(!stored.includes('Alvarez'));
  });

  it('uses a fresh nonce per write, so identical bodies differ on disk', () => {
    process.env.BOOTH_ENC_KEY = KEY;
    const body = JSON.stringify({ name: 'Mike' });
    assert.notEqual(encrypt(body), encrypt(body));
  });

  it('refuses to decrypt tampered ciphertext', () => {
    process.env.BOOTH_ENC_KEY = KEY;
    const envelope = JSON.parse(encrypt(JSON.stringify({ name: 'Mike' })));
    const ct = Buffer.from(envelope.ct, 'base64');
    ct[0] ^= 0xff;
    envelope.ct = ct.toString('base64');
    assert.throws(() => decrypt(JSON.stringify(envelope)));
  });

  it('refuses to decrypt under the wrong key', () => {
    process.env.BOOTH_ENC_KEY = KEY;
    const stored = encrypt(JSON.stringify({ name: 'Mike' }));
    process.env.BOOTH_ENC_KEY = 'B'.repeat(43) + '=';
    assert.throws(() => decrypt(stored));
  });

  it('fails loudly when the key is missing or the wrong length', () => {
    delete process.env.BOOTH_ENC_KEY;
    assert.throws(() => encrypt('x'), /BOOTH_ENC_KEY is not set/);

    process.env.BOOTH_ENC_KEY = Buffer.from('too short').toString('base64');
    assert.throws(() => encrypt('x'), /must decode to 32 bytes/);
  });
});

describe('effectiveCaptureTime', () => {
  const ok = validateSubmission(submission({ booth_day: '2026-08-12' }), SHOW);
  if (!ok.ok) throw new Error('fixture invalid');
  const base = toStoredLead(ok.submission, '2026-08-12T15:00:00.000Z', SHOW) as Lead;

  it('prefers the earlier of captured_at and received_at', () => {
    // The offline queue means a 10am capture can upload at 6pm; the meeting
    // time is what the follow-up cadence should count from.
    const lead = {
      ...base,
      captured_at: '2026-08-12T15:00:00.000Z',
      received_at: '2026-08-12T23:00:00.000Z',
    };
    assert.equal(effectiveCaptureTime(lead, SHOW), '2026-08-12T15:00:00.000Z');
  });

  it('clamps a badly skewed device clock into the show window', () => {
    const lead = { ...base, captured_at: '2019-01-01T00:00:00.000Z' };
    assert.equal(effectiveCaptureTime(lead, SHOW), '2026-08-12T00:00:00.000Z');
  });

  it('clamps a future-dated device clock to the end of the show', () => {
    const lead = {
      ...base,
      captured_at: '2027-03-01T00:00:00.000Z',
      received_at: '2027-03-01T00:00:00.000Z',
    };
    assert.equal(effectiveCaptureTime(lead, SHOW), '2026-08-13T23:59:59.000Z');
  });

  it('falls back to the booth day of the lead when the show is not passed', () => {
    const lead = { ...base, captured_at: '2019-01-01T00:00:00.000Z' };
    assert.equal(effectiveCaptureTime(lead), '2026-08-12T00:00:00.000Z');
  });
});

describe('multi-show', () => {
  it('stamps each lead with the show it was captured at', () => {
    const ok = validateSubmission(submission(), SHOW);
    assert.ok(ok.ok);
    if (!ok.ok) return;
    const a = toStoredLead(ok.submission, '2026-08-12T15:00:00.000Z', SHOW);
    const b = toStoredLead(ok.submission, '2027-03-02T15:00:00.000Z', { code: 'SPRING27', name: 'Spring Home Show 2027' });
    assert.equal(a.event_code, 'HBE2026');
    assert.equal(b.event_code, 'SPRING27');
    assert.equal(b.event_name, 'Spring Home Show 2027');
  });

  it('keeps a booth_day inside the show and replaces one outside it', () => {
    const inside = validateSubmission(submission({ booth_day: '2026-08-13' }), SHOW);
    assert.equal(inside.ok && inside.submission.booth_day, '2026-08-13');
    const outside = validateSubmission(submission({ booth_day: '2025-01-01' }), SHOW);
    assert.equal(outside.ok && outside.submission.booth_day, '2026-08-12');
  });

  it('lists every show day inclusive', () => {
    assert.deepEqual(showDays('2026-08-12', '2026-08-14'), ['2026-08-12', '2026-08-13', '2026-08-14']);
    assert.deepEqual(showDays('2026-12-31', '2027-01-01'), ['2026-12-31', '2027-01-01']);
  });

  it('opens capture only on show days, only when switched on, in Houston time', () => {
    const show = { active: true, start_date: '2026-08-12', end_date: '2026-08-13' };
    // 2026-08-14 03:00 UTC is still the evening of the 13th in Houston.
    assert.equal(showIsOpen(show, new Date('2026-08-14T03:00:00Z')), true);
    assert.equal(showIsOpen(show, new Date('2026-08-14T06:00:00Z')), false);
    assert.equal(showIsOpen(show, new Date('2026-08-11T12:00:00Z')), false);
    assert.equal(showIsOpen({ ...show, active: false }, new Date('2026-08-12T15:00:00Z')), false);
    assert.equal(houstonToday(new Date('2026-08-14T03:00:00Z')), '2026-08-13');
  });

  it('validates a new show from the admin', () => {
    const ok = validateShowInput({ code: 'hbe 2027', name: 'Houston Builders Expo 2027', start_date: '2027-08-11', end_date: '2027-08-12' });
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.equal(ok.show.code, 'HBE-2027');
      assert.equal(ok.show.active, true);
      assert.equal(ok.show.ack_email, false);
    }
    const backwards = validateShowInput({ code: 'X1', name: 'x', start_date: '2027-08-12', end_date: '2027-08-11' });
    assert.equal(!backwards.ok && backwards.field, 'end_date');
    const noCode = validateShowInput({ code: '', name: 'x', start_date: '2027-08-12' });
    assert.equal(!noCode.ok && noCode.field, 'code');
  });
});

describe('CSV export', () => {
  it('keeps the frozen column order and appends event_name last', () => {
    assert.equal(LEAD_CSV_FIELDS[0], 'lead_id');
    assert.equal(LEAD_CSV_FIELDS[LEAD_CSV_FIELDS.length - 1], 'event_name');
  });

  it('quotes values and neutralises spreadsheet formulas', () => {
    const ok = validateSubmission(submission({ name: '=HYPERLINK("x")', company: 'Smith, "Jr" & Co' }), SHOW);
    assert.ok(ok.ok);
    if (!ok.ok) return;
    const lead = toStoredLead(ok.submission, '2026-08-12T15:00:00.000Z', SHOW);
    const csv = leadsToCsv([lead]);
    assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
    assert.ok(csv.includes('"Smith, ""Jr"" & Co"'));
    assert.ok(csv.includes('"kitchen; closets"'));
    assert.equal(csv.trim().split('\r\n').length, 2);
  });
});
