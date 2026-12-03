/**
 * Trade-show lead types for the frontend.
 *
 * This is a pure re-export of api/_lib/leadSchema.ts, which is the canonical
 * definition. It is deliberately NOT a copy: the booth form, the ack email, the
 * CSV export, the Drive drop, and the CRM import all have to agree on this
 * shape, and the one thing guaranteed to break that agreement is two
 * hand-maintained copies drifting apart.
 *
 * (The older ContactMessage type is duplicated between src/types/index.ts and
 * api/_lib/contactStore.ts. That predates this file — don't copy the pattern.)
 */

export type {
  Lead,
  LeadSubmission,
  LeadSegment,
  LeadInterest,
  LeadTimeline,
  LeadSource,
  LeadDisposition,
  LeadClientMeta,
  CaptureMode,
  CompanionCollateral,
  ValidationResult,
  TradeShow,
  TradeShowInput,
  BoothShowInfo,
} from '../../api/_lib/leadSchema';

/** A show as the admin list returns it. */
export type AdminTradeShow = import('../../api/_lib/leadSchema').TradeShow & {
  lead_count: number;
};

export {
  SCHEMA_VERSION,
  SEGMENTS,
  INTERESTS,
  TIMELINES,
  SOURCES,
  DISPOSITIONS,
  CAPTURE_MODES,
  SEGMENT_LABELS,
  INTEREST_LABELS,
  TIMELINE_LABELS,
  SOURCE_LABELS,
  DISPOSITION_LABELS,
  SEGMENT_COLLATERAL,
  LEAD_CSV_FIELDS,
  normalizePhone,
  normalizeEmail,
  validateSubmission,
} from '../../api/_lib/leadSchema';
