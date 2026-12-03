/**
 * Trade-show lead schema — the frozen contract.
 *
 * This is the SINGLE taxonomy shared by every stage of the lead pipeline:
 *
 *   booth capture form  ->  /api/booth/submit  ->  Vercel Blob
 *                       ->  ack email (segment picks the companion PDF)
 *                       ->  /api/booth/export (CSV + JSON)
 *                       ->  Drive drop G:\...\00_ADMIN\SYNC\LEADS\
 *                       ->  follow-up engine cadence (lead_engine.py)
 *                       ->  Ops CRM migration 061 (trade_show_leads)
 *
 * Field names are snake_case on purpose: they cross TypeScript -> CSV -> JSONL
 * -> Python -> Postgres, and a single casing convention end to end means no
 * mapping layer anywhere.
 *
 * Enum values are machine tokens with a separate label map (mirroring
 * PROJECT_TYPE_LABELS in contactEmail.ts), so display copy can change without
 * breaking stored data or the CRM import.
 *
 * The Lead record is a contract: the Drive drop (LEADS-SPEC.md, beside
 * MANIFEST-SPEC.md) and the COLFAX ingest are built against schema_version 1.
 * Add fields, never rename or remove them, and bump SCHEMA_VERSION if the shape
 * changes.
 *
 * MULTI-SHOW (2026-12-03)
 * -----------------------
 * Shows are data, not constants: each one is a TradeShow record created in the
 * admin (see showStore.ts). Every lead is stamped with its show's event_code and
 * event_name, and all leads from all shows live in one master list. Nothing in
 * this file names a particular show any more.
 */

export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Shows
// ---------------------------------------------------------------------------

/**
 * One trade show / expo / event. Created and edited in the admin.
 *
 * The tokens are generated server-side when the show is created and are only
 * valid while the show is open, so a link from an old show stops working on
 * its own.
 */
export interface TradeShow {
  /** Short machine code, e.g. "HBE2026". Upper-case letters, digits, dashes. Stamped on every lead. */
  code: string;
  /** Display name, e.g. "Houston Builders Expo 2026". Stamped on every lead. */
  name: string;
  location: string;
  /** First show day, YYYY-MM-DD (America/Chicago). */
  start_date: string;
  /** Last show day, YYYY-MM-DD, inclusive. */
  end_date: string;
  /** Capture is accepted only when true AND today is within the dates. */
  active: boolean;
  /** Send the visitor the segment's companion guide after capture. */
  ack_email: boolean;
  staff_token: string;
  kiosk_token: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

/** What the admin sees and edits: the show minus nothing (admin is trusted). */
export type TradeShowInput = Pick<
  TradeShow,
  'code' | 'name' | 'location' | 'start_date' | 'end_date' | 'active' | 'ack_email' | 'notes'
>;

/** What the booth device is told about its show. No tokens. */
export interface BoothShowInfo {
  code: string;
  name: string;
  location: string;
  start_date: string;
  end_date: string;
  days: string[];
  today: string;
}

const SHOW_CODE_RE = /^[A-Z0-9][A-Z0-9-]{1,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date in Houston as YYYY-MM-DD (en-CA renders that way). */
export function houstonToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Every calendar day from start to end inclusive. Capped at 31 days. */
export function showDays(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  while (d <= last && out.length < 31) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

export type ShowValidation =
  | { ok: true; show: TradeShowInput }
  | { ok: false; field: string; error: string };

/** Validate an admin create/edit of a show. */
export function validateShowInput(input: unknown): ShowValidation {
  if (!input || typeof input !== 'object') {
    return { ok: false, field: 'body', error: 'Expected a JSON object' };
  }
  const raw = input as Record<string, unknown>;
  const code = clampString(raw.code, 32).toUpperCase().replace(/\s+/g, '-');
  if (!SHOW_CODE_RE.test(code)) {
    return {
      ok: false,
      field: 'code',
      error: 'Code: 2-32 characters, letters, digits and dashes (e.g. HBE2027)',
    };
  }
  const name = clampString(raw.name, 120);
  if (!name) return { ok: false, field: 'name', error: 'Show name is required' };

  const start_date = clampString(raw.start_date, 10);
  const end_date = clampString(raw.end_date, 10) || start_date;
  if (!DATE_RE.test(start_date)) {
    return { ok: false, field: 'start_date', error: 'Start date is required' };
  }
  if (!DATE_RE.test(end_date) || end_date < start_date) {
    return { ok: false, field: 'end_date', error: 'End date must be on or after the start date' };
  }
  if (showDays(start_date, end_date).length > 30) {
    return { ok: false, field: 'end_date', error: 'A show can run at most 30 days' };
  }

  return {
    ok: true,
    show: {
      code,
      name,
      location: clampString(raw.location, 160),
      start_date,
      end_date,
      active: raw.active !== false,
      ack_email: raw.ack_email === true,
      notes: clampString(raw.notes, 2000),
    },
  };
}

/** Is capture open for this show right now? Fails shut. */
export function showIsOpen(
  show: Pick<TradeShow, 'active' | 'start_date' | 'end_date'>,
  now: Date = new Date()
): boolean {
  if (!show.active) return false;
  const today = houstonToday(now);
  return today >= show.start_date && today <= show.end_date;
}

export function boothShowInfo(show: TradeShow, now: Date = new Date()): BoothShowInfo {
  return {
    code: show.code,
    name: show.name,
    location: show.location,
    start_date: show.start_date,
    end_date: show.end_date,
    days: showDays(show.start_date, show.end_date),
    today: houstonToday(now),
  };
}

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const SEGMENTS = [
  'builder',
  'contractor',
  'homeowner',
  'commercial',
  'dealer',
] as const;
export type LeadSegment = (typeof SEGMENTS)[number];

export const INTERESTS = [
  'kitchen',
  'closets',
  'vanities',
  'commercial_casework',
  'flooring',
  'glass',
  'lighting',
] as const;
export type LeadInterest = (typeof INTERESTS)[number];

export const TIMELINES = ['now', '1_3mo', '3_6mo', 'looking'] as const;
export type LeadTimeline = (typeof TIMELINES)[number];

export const SOURCES = [
  'walked_by',
  'referral',
  'existing_customer',
  'online',
  'advertising',
  'other',
] as const;
export type LeadSource = (typeof SOURCES)[number];

export const DISPOSITIONS = [
  'new',
  'working',
  'qualified',
  'unqualified',
  'won',
  'lost',
] as const;
export type LeadDisposition = (typeof DISPOSITIONS)[number];

export const CAPTURE_MODES = ['staff', 'self'] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

// ---------------------------------------------------------------------------
// Display labels (booth UI + admin table + digest). Never stored.
// ---------------------------------------------------------------------------

export const SEGMENT_LABELS: Record<LeadSegment, string> = {
  builder: 'Builder',
  contractor: 'Contractor',
  homeowner: 'Homeowner',
  commercial: 'Commercial',
  dealer: 'Dealer / Distributor',
};

export const INTEREST_LABELS: Record<LeadInterest, string> = {
  kitchen: 'Kitchen',
  closets: 'Closets',
  vanities: 'Vanities',
  commercial_casework: 'Commercial casework',
  flooring: 'Flooring',
  glass: 'Glass',
  lighting: 'Lighting',
};

export const TIMELINE_LABELS: Record<LeadTimeline, string> = {
  now: 'Ready now',
  '1_3mo': '1-3 months',
  '3_6mo': '3-6 months',
  looking: 'Just looking',
};

export const SOURCE_LABELS: Record<LeadSource, string> = {
  walked_by: 'Walked by the booth',
  referral: 'Referral',
  existing_customer: 'Existing customer',
  online: 'Found us online',
  advertising: 'Saw an ad',
  other: 'Other',
};

export const DISPOSITION_LABELS: Record<LeadDisposition, string> = {
  new: 'New',
  working: 'Working',
  qualified: 'Qualified',
  unqualified: 'Unqualified',
  won: 'Won',
  lost: 'Lost',
};

// ---------------------------------------------------------------------------
// Segment -> follow-up collateral
// ---------------------------------------------------------------------------

export interface CompanionCollateral {
  /** Primary guide, matched to the segment. Site-relative. */
  companion: string;
  /** Extra pieces linked below the primary guide. */
  extras: string[];
}

/**
 * The four booklet companion editions map onto the segment taxonomy directly.
 *
 * `dealer` has no edition of its own — it gets the builder guide (trade/volume
 * framing is the closest of the four) plus both product flyers to compensate.
 * Flagged for review after the show; if dealer volume justifies it, the brochure
 * build system can emit a fifth edition.
 */
export const SEGMENT_COLLATERAL: Record<LeadSegment, CompanionCollateral> = {
  builder: {
    companion: '/downloads/companion-builder.pdf',
    extras: ['/YuDeZign_Finishes_Catalog.pdf'],
  },
  contractor: {
    companion: '/downloads/companion-contractor.pdf',
    extras: ['/YuDeZign_Finishes_Catalog.pdf'],
  },
  homeowner: {
    companion: '/downloads/companion-home.pdf',
    extras: ['/YuDeZign_Finishes_Catalog.pdf'],
  },
  commercial: {
    companion: '/downloads/companion-commercial.pdf',
    extras: ['/YuDeZign_Finishes_Catalog.pdf'],
  },
  dealer: {
    companion: '/downloads/companion-builder.pdf',
    extras: [
      '/YuDeZign_Finishes_Catalog.pdf',
      '/downloads/flyer-cabinets.pdf',
      '/downloads/flyer-closets.pdf',
    ],
  },
};

/** Business-card photos live under booth/cards/ in this site's Blob store. */
export const CARD_PHOTO_URL_RE =
  /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/booth\/cards\/[A-Za-z0-9_./-]+$/;

/** The companion guide first, then the extras, for one segment. */
export function collateralFor(segment: LeadSegment): string[] {
  const c = SEGMENT_COLLATERAL[segment] ?? SEGMENT_COLLATERAL.homeowner;
  return [c.companion, ...c.extras];
}

/** ack_error marker for a kiosk lead whose guide email waits for an admin click. */
export const KIOSK_ACK_PENDING = 'Kiosk lead: send the guide from the admin';

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

export interface LeadClientMeta {
  user_agent?: string;
  tz_offset_min?: number;
  /** How long the lead sat in the offline queue before upload, in ms. */
  queued_ms?: number;
  /** Upload attempts before this one succeeded. */
  attempts?: number;
  app_version?: string;
}

export interface Lead {
  schema_version: number;

  /** uuid v4, generated CLIENT-side the moment capture starts. PK + idempotency key. */
  lead_id: string;
  /** ISO-8601 with offset. Client clock at save. The real meeting time — drives cadence. */
  captured_at: string;
  /** ISO-8601 UTC. Server clock at first successful write. Proves upload; orders the drop file. */
  received_at: string;

  event_code: string;
  event_name: string;
  booth_day: string;
  capture_mode: CaptureMode;
  staff_initials: string;

  name: string;
  company: string;
  title: string;
  /** Lowercased + trimmed. */
  email: string;
  /** "+1XXXXXXXXXX" when parseable, else ''. */
  phone: string;
  /** Exactly what was typed — never lose a number to a normalizer bug. */
  phone_raw: string;
  zip: string;

  segment: LeadSegment;
  interests: LeadInterest[];
  timeline: LeadTimeline;
  scope_note: string;
  source: LeadSource;
  source_note: string;
  consent_email: boolean;

  card_photo_urls: string[];
  /** True when a photo was captured but had to be dropped. A lead outranks its photo. */
  photo_dropped: boolean;

  ack_sent_at: string | null;
  ack_error: string | null;

  disposition: LeadDisposition;
  last_touch_at: string | null;
  touch_count: number;
  notes_internal: string;
  /** Set post-show by the dedupe pass. Flag only — never auto-merge. */
  possible_duplicate_of: string | null;

  /** Set when the spam gate quarantined a kiosk submission. Stored, never discarded. */
  spam_reason?: string;

  client_meta: LeadClientMeta;
}

/** What the client sends. The server owns received_at, ack_*, and the workflow fields. */
export type LeadSubmission = Omit<
  Lead,
  | 'schema_version'
  | 'received_at'
  | 'event_code'
  | 'event_name'
  | 'ack_sent_at'
  | 'ack_error'
  | 'disposition'
  | 'last_touch_at'
  | 'touch_count'
  | 'possible_duplicate_of'
  | 'spam_reason'
>;

// ---------------------------------------------------------------------------
// Field order — shared by the CSV export and the Drive drop. Order is frozen.
// ---------------------------------------------------------------------------

export const LEAD_CSV_FIELDS: (keyof Lead)[] = [
  'lead_id',
  'captured_at',
  'received_at',
  'event_code',
  'booth_day',
  'capture_mode',
  'staff_initials',
  'name',
  'company',
  'title',
  'email',
  'phone',
  'phone_raw',
  'zip',
  'segment',
  'interests',
  'timeline',
  'scope_note',
  'source',
  'source_note',
  'consent_email',
  'card_photo_urls',
  'photo_dropped',
  'ack_sent_at',
  'disposition',
  'last_touch_at',
  'touch_count',
  'notes_internal',
  'possible_duplicate_of',
  // Appended 2026-12-03 for the multi-show master list. Append only.
  'event_name',
];

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Loose email check. Deliberately permissive — a booth typo must not lose a lead. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * US phone -> E.164. Returns '' when the digits don't look like a US number, in
 * which case phone_raw still carries whatever was typed.
 */
export function normalizePhone(raw: string): string {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return '';
}

export function normalizeEmail(raw: string): string {
  return (raw || '').trim().toLowerCase();
}

function clampString(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ValidationFailure {
  ok: false;
  /** Which field to point the staffer at. Surfaced in the offline queue drawer. */
  field: string;
  error: string;
}

export type ValidationResult =
  | { ok: true; submission: LeadSubmission }
  | ValidationFailure;

/**
 * Validate and normalize an inbound capture.
 *
 * Deliberately forgiving: only `lead_id`, `name`, and one of email/phone are
 * required. Everything else falls back to a safe default, because a half-filled
 * lead is worth infinitely more than a rejected one. Unknown enum values fall
 * back rather than failing — a booth device running stale JS after a mid-show
 * deploy must not start throwing 400s.
 */
export function validateSubmission(
  input: unknown,
  window?: Pick<TradeShow, 'start_date' | 'end_date'>
): ValidationResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, field: 'body', error: 'Expected a JSON object' };
  }
  const raw = input as Record<string, unknown>;

  const lead_id = clampString(raw.lead_id, 64);
  if (!UUID_V4_RE.test(lead_id)) {
    return { ok: false, field: 'lead_id', error: 'lead_id must be a UUID v4' };
  }

  const name = clampString(raw.name, 200);
  if (!name) {
    return { ok: false, field: 'name', error: 'Name is required' };
  }

  const email = normalizeEmail(clampString(raw.email, 254));
  if (email && !EMAIL_RE.test(email)) {
    return { ok: false, field: 'email', error: 'That email address looks wrong' };
  }

  const phone_raw = clampString(raw.phone_raw ?? raw.phone, 40);
  const phone = normalizePhone(phone_raw);

  if (!email && !phone_raw) {
    return {
      ok: false,
      field: 'email',
      error: 'Add an email or a phone number so we can follow up',
    };
  }

  const captured_at = clampString(raw.captured_at, 40) || new Date().toISOString();

  const segment = (SEGMENTS as readonly string[]).includes(
    clampString(raw.segment, 40)
  )
    ? (raw.segment as LeadSegment)
    : 'homeowner';

  const timeline = (TIMELINES as readonly string[]).includes(
    clampString(raw.timeline, 40)
  )
    ? (raw.timeline as LeadTimeline)
    : 'looking';

  const source = (SOURCES as readonly string[]).includes(clampString(raw.source, 40))
    ? (raw.source as LeadSource)
    : 'walked_by';

  const capture_mode = (CAPTURE_MODES as readonly string[]).includes(
    clampString(raw.capture_mode, 20)
  )
    ? (raw.capture_mode as CaptureMode)
    : 'staff';

  const interests = asArray(raw.interests)
    .map((i) => clampString(i, 40))
    .filter((i): i is LeadInterest => (INTERESTS as readonly string[]).includes(i));

  // Only photos this site uploaded (see /api/booth?part=photo). Anything else
  // could be a javascript: or tracking URL rendered as a link in the admin.
  const card_photo_urls = asArray(raw.card_photo_urls)
    .map((u) => clampString(u, 500))
    .filter((u) => CARD_PHOTO_URL_RE.test(u))
    .slice(0, 4);

  const boothDay = clampString(raw.booth_day, 20);

  const metaRaw = (raw.client_meta ?? {}) as Record<string, unknown>;
  const client_meta: LeadClientMeta = {
    user_agent: clampString(metaRaw.user_agent, 300) || undefined,
    tz_offset_min:
      typeof metaRaw.tz_offset_min === 'number' ? metaRaw.tz_offset_min : undefined,
    queued_ms: typeof metaRaw.queued_ms === 'number' ? metaRaw.queued_ms : undefined,
    attempts: typeof metaRaw.attempts === 'number' ? metaRaw.attempts : undefined,
    app_version: clampString(metaRaw.app_version, 40) || undefined,
  };

  return {
    ok: true,
    submission: {
      lead_id,
      captured_at,
      booth_day: resolveBoothDay(boothDay, window),
      capture_mode,
      staff_initials: clampString(raw.staff_initials, 4).toUpperCase(),

      name,
      company: clampString(raw.company, 200),
      title: clampString(raw.title, 120),
      email,
      phone,
      phone_raw,
      zip: clampString(raw.zip, 12),

      segment,
      interests,
      timeline,
      scope_note: clampString(raw.scope_note, 2000),
      source,
      source_note: clampString(raw.source_note, 300),
      // Staff mode is implied consent — they handed over a card. Kiosk mode
      // sends an explicit checkbox.
      consent_email:
        typeof raw.consent_email === 'boolean'
          ? raw.consent_email
          : capture_mode === 'staff',

      card_photo_urls,
      photo_dropped: raw.photo_dropped === true,

      notes_internal: clampString(raw.notes_internal, 2000),
      client_meta,
    },
  };
}

/**
 * booth_day is advisory: a sent day inside the show is kept; otherwise today
 * (Houston) if that is a show day, else the first show day. With no show window
 * any well-formed date is kept, falling back to today.
 */
function resolveBoothDay(
  sent: string,
  window?: Pick<TradeShow, 'start_date' | 'end_date'>
): string {
  const today = houstonToday();
  if (!window) return DATE_RE.test(sent) ? sent : today;
  const inShow = (d: string) =>
    DATE_RE.test(d) && d >= window.start_date && d <= window.end_date;
  if (inShow(sent)) return sent;
  if (inShow(today)) return today;
  return window.start_date;
}

/** Fill in the server-owned fields to make a complete, storable Lead. */
export function toStoredLead(
  submission: LeadSubmission,
  receivedAt: string,
  show: Pick<TradeShow, 'code' | 'name'>
): Lead {
  return {
    ...submission,
    schema_version: SCHEMA_VERSION,
    received_at: receivedAt,
    event_code: show.code,
    event_name: show.name,
    ack_sent_at: null,
    ack_error: null,
    disposition: 'new',
    last_touch_at: null,
    touch_count: 0,
    possible_duplicate_of: null,
  };
}

/**
 * The timestamp the follow-up cadence counts from.
 *
 * captured_at (client clock) and received_at (server clock) can differ by hours
 * once the offline queue is involved, and a booth device with a wrong clock can
 * put captured_at anywhere. Take the earlier of the two, then clamp into the
 * show window so a badly-skewed device can't schedule follow-ups a year out.
 * Without the show, the lead's own booth_day is the window.
 */
export function effectiveCaptureTime(
  lead: Lead,
  show?: Pick<TradeShow, 'start_date' | 'end_date'>
): string {
  const candidates = [lead.captured_at, lead.received_at]
    .map((t) => Date.parse(t))
    .filter((t) => !Number.isNaN(t));
  if (candidates.length === 0) return lead.received_at;

  const earliest = Math.min(...candidates);
  const first = show?.start_date ?? lead.booth_day;
  const last = show?.end_date ?? lead.booth_day;
  const floor = Date.parse(`${first}T00:00:00Z`);
  const ceiling = Date.parse(`${last}T23:59:59Z`);
  if (Number.isNaN(floor) || Number.isNaN(ceiling)) {
    return new Date(earliest).toISOString();
  }

  return new Date(Math.min(Math.max(earliest, floor), ceiling)).toISOString();
}
