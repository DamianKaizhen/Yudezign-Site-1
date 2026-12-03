import { Fragment, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { Copy, Download, Mail, Phone, Plus, QrCode, RefreshCw, Trash2, X } from 'lucide-react';
import AdminLayout from '../../components/admin/AdminLayout';
import ProtectedRoute from '../../components/admin/ProtectedRoute';
import {
  DISPOSITIONS,
  DISPOSITION_LABELS,
  INTEREST_LABELS,
  SEGMENTS,
  SEGMENT_LABELS,
  TIMELINE_LABELS,
  type AdminTradeShow,
  type Lead,
  type LeadDisposition,
  type TradeShowInput,
} from '../../types/lead';

/**
 * Admin: trade shows + the master lead list.
 *
 * Each show is created here and gets its own staff link and kiosk link (QR).
 * Every lead from every show lands in one master list, filterable by show and
 * exportable to CSV.
 */

const API = '/api/admin/leads';

const FIELD =
  'w-full rounded-lg border border-luxury-sand bg-white px-3 py-2 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:bg-luxury-cream';
const SMALL_BTN =
  'rounded-lg border border-primary px-3 py-2 text-sm font-medium text-primary hover:bg-primary hover:text-white transition-colors';
const SMALL_PRIMARY =
  'rounded-lg bg-primary px-3 py-2 text-sm font-medium text-white hover:bg-primary-dark transition-colors';

function houstonToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function showStatus(s: AdminTradeShow): { label: string; cls: string } {
  const today = houstonToday();
  if (!s.active) return { label: 'Switched off', cls: 'bg-gray-100 text-gray-700' };
  if (today < s.start_date) return { label: 'Upcoming', cls: 'bg-blue-100 text-blue-700' };
  if (today > s.end_date) return { label: 'Ended', cls: 'bg-gray-100 text-gray-700' };
  return { label: 'Capturing now', cls: 'bg-green-100 text-green-700' };
}

const DISPOSITION_CLS: Record<LeadDisposition, string> = {
  new: 'bg-green-100 text-green-800',
  working: 'bg-blue-100 text-blue-800',
  qualified: 'bg-purple-100 text-purple-800',
  unqualified: 'bg-gray-100 text-gray-700',
  won: 'bg-emerald-200 text-emerald-900',
  lost: 'bg-red-100 text-red-800',
};

const EMPTY_SHOW: TradeShowInput = {
  code: '',
  name: '',
  location: '',
  start_date: '',
  end_date: '',
  active: true,
  ack_email: false,
  notes: '',
};

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const err = new Error(body.error || `Request failed (${res.status})`) as Error & {
      setup?: boolean;
    };
    err.setup = body.setup_required === true;
    throw err;
  }
  return body as T;
}

function boothLink(token: string): string {
  return `${window.location.origin}/booth?k=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// Show form
// ---------------------------------------------------------------------------

function ShowForm({
  initial,
  editingCode,
  onClose,
}: {
  initial: TradeShowInput;
  editingCode: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<TradeShowInput>(initial);
  const [error, setError] = useState('');

  const save = useMutation({
    mutationFn: () =>
      editingCode
        ? api(`${API}?resource=shows&code=${encodeURIComponent(editingCode)}`, {
            method: 'PUT',
            body: JSON.stringify(form),
          })
        : api(`${API}?resource=shows`, { method: 'POST', body: JSON.stringify(form) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tradeShows'] });
      onClose();
    },
    onError: (e: Error) => setError(e.message),
  });

  const set = <K extends keyof TradeShowInput>(k: K, v: TradeShowInput[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setError('');
        save.mutate();
      }}
      className="bg-white rounded-lg shadow-luxury p-6 mb-6 space-y-4"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold">{editingCode ? `Edit ${editingCode}` : 'New show'}</h3>
        <button type="button" onClick={onClose} className="p-1 text-luxury-gray-500" aria-label="Close">
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md:col-span-2">
          <label className="block text-sm font-medium mb-1" htmlFor="show-name">Show name</label>
          <input id="show-name" className={FIELD} placeholder="Houston Builders Expo 2027" value={form.name} onChange={(e) => set('name', e.target.value)} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="show-code">Short code</label>
          <input
            id="show-code"
            className={`${FIELD} uppercase`}
            placeholder="HBE2027"
            disabled={Boolean(editingCode)}
            value={form.code}
            onChange={(e) => set('code', e.target.value.toUpperCase())}
          />
          <p className="text-xs text-luxury-gray-500 mt-1">Stamped on every lead. Can't change later.</p>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="show-start">First day</label>
          <input id="show-start" type="date" className={FIELD} value={form.start_date} onChange={(e) => set('start_date', e.target.value)} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="show-end">Last day</label>
          <input id="show-end" type="date" className={FIELD} value={form.end_date} onChange={(e) => set('end_date', e.target.value)} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="show-loc">Location</label>
          <input id="show-loc" className={FIELD} placeholder="NRG Center, Houston" value={form.location} onChange={(e) => set('location', e.target.value)} />
        </div>
      </div>
      <div className="flex flex-col md:flex-row gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} />
          Capture switched on (links work on the show days only)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.ack_email} onChange={(e) => set('ack_email', e.target.checked)} />
          Email each visitor their guide straight away
        </label>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1" htmlFor="show-notes">Notes</label>
        <textarea id="show-notes" rows={2} className={FIELD} value={form.notes} onChange={(e) => set('notes', e.target.value)} />
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <button type="submit" className="btn-primary" disabled={save.isPending}>
        {save.isPending ? 'Saving…' : editingCode ? 'Save changes' : 'Create show'}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Links panel (staff + kiosk QR)
// ---------------------------------------------------------------------------

function LinksPanel({ show, onClose }: { show: AdminTradeShow; onClose: () => void }) {
  const qc = useQueryClient();
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState('');
  const staff = boothLink(show.staff_token);
  const kiosk = boothLink(show.kiosk_token);

  useEffect(() => {
    QRCode.toDataURL(kiosk, { width: 320, margin: 1, color: { dark: '#0f4c3a' } })
      .then(setQr)
      .catch(() => setQr(''));
  }, [kiosk]);

  const rotate = useMutation({
    mutationFn: () =>
      api(`${API}?resource=shows&code=${encodeURIComponent(show.code)}`, {
        method: 'PUT',
        body: JSON.stringify({ ...show, rotate_tokens: true }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tradeShows'] }),
  });

  const copy = async (text: string, which: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      window.setTimeout(() => setCopied(''), 2000);
    } catch {
      window.prompt('Copy this link', text);
    }
  };

  return (
    <div className="bg-luxury-cream rounded-lg p-5 mt-4 space-y-4">
      <div className="flex items-center justify-between">
        <h4 className="font-semibold">Booth links for {show.name}</h4>
        <button type="button" onClick={onClose} className="p-1 text-luxury-gray-500" aria-label="Close">
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <p className="text-sm font-medium mb-1">Staff link (full form, for YuDeZign staff phones)</p>
          <p className="text-xs break-all bg-white rounded p-2 border">{staff}</p>
          <button type="button" onClick={() => copy(staff, 'staff')} className="mt-2 text-sm text-primary flex items-center gap-1">
            <Copy className="w-4 h-4" /> {copied === 'staff' ? 'Copied' : 'Copy staff link'}
          </button>
          <p className="text-xs text-luxury-gray-500 mt-3">
            Keep this one private. Send it to staff by text; they open it once on their phone.
          </p>
        </div>
        <div>
          <p className="text-sm font-medium mb-1">Kiosk link (visitors fill it in themselves)</p>
          {qr && <img src={qr} alt={`QR code for the ${show.name} kiosk`} className="w-40 h-40 bg-white p-2 rounded border" />}
          <div className="flex gap-4 mt-2">
            <button type="button" onClick={() => copy(kiosk, 'kiosk')} className="text-sm text-primary flex items-center gap-1">
              <Copy className="w-4 h-4" /> {copied === 'kiosk' ? 'Copied' : 'Copy kiosk link'}
            </button>
            {qr && (
              <a href={qr} download={`booth-qr-${show.code}.png`} className="text-sm text-primary flex items-center gap-1">
                <Download className="w-4 h-4" /> QR image
              </a>
            )}
          </div>
        </div>
      </div>
      <div className="border-t pt-3 flex flex-col md:flex-row md:items-center gap-2 justify-between">
        <p className="text-xs text-luxury-gray-600">
          Links only work while the show is switched on and on its show days (staff uploads get 3 extra days to clear a phone's queue).
        </p>
        <button
          type="button"
          onClick={() => {
            if (window.confirm('Issue new links? The old staff and kiosk links stop working immediately.')) rotate.mutate();
          }}
          className="text-sm text-red-700 flex items-center gap-1 shrink-0"
          disabled={rotate.isPending}
        >
          <RefreshCw className="w-4 h-4" /> Issue new links
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function TradeShowLeads() {
  const qc = useQueryClient();
  const [formFor, setFormFor] = useState<{ initial: TradeShowInput; code: string | null } | null>(null);
  const [linksFor, setLinksFor] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState('');
  const [segmentFilter, setSegmentFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [openLead, setOpenLead] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');

  const showsQ = useQuery({
    queryKey: ['tradeShows'],
    queryFn: () => api<{ data: AdminTradeShow[]; smtp_configured: boolean }>(`${API}?resource=shows`),
    retry: false,
  });

  const leadsQ = useQuery({
    queryKey: ['tradeShowLeads'],
    queryFn: () =>
      api<{ data: Lead[]; errors: { pathname: string; error: string }[] }>(`${API}?resource=leads`),
    enabled: showsQ.isSuccess,
  });

  const updateLead = useMutation({
    mutationFn: (
      body: Partial<Lead> & {
        event_code: string;
        lead_id: string;
        log_touch?: boolean;
        clear_spam?: boolean;
        send_ack?: boolean;
      }
    ) => api<{ data: Lead }>(`${API}?resource=leads`, { method: 'PUT', body: JSON.stringify(body) }),
    // Use the saved record from the response, not a refetch, so the list never
    // shows an older copy than the one just written.
    onSuccess: (result) => {
      qc.setQueryData<{ data: Lead[]; errors: { pathname: string; error: string }[] }>(
        ['tradeShowLeads'],
        (old) =>
          old && {
            ...old,
            data: old.data.map((l) => (l.lead_id === result.data.lead_id ? result.data : l)),
          }
      );
    },
    onError: (e: Error) => window.alert(e.message),
  });

  const removeLead = useMutation({
    mutationFn: (lead: Lead) =>
      api(`${API}?resource=leads&show=${encodeURIComponent(lead.event_code)}&id=${lead.lead_id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tradeShowLeads'] });
      qc.invalidateQueries({ queryKey: ['tradeShows'] });
    },
  });

  const shows = showsQ.data?.data ?? [];
  const leads = useMemo(() => leadsQ.data?.data ?? [], [leadsQ.data]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return leads.filter((l) => {
      if (showFilter && l.event_code !== showFilter) return false;
      if (segmentFilter && l.segment !== segmentFilter) return false;
      if (statusFilter && l.disposition !== statusFilter) return false;
      if (needle) {
        const hay = `${l.name} ${l.company} ${l.email} ${l.phone_raw} ${l.zip}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [leads, showFilter, segmentFilter, statusFilter, search]);

  const csvHref = `${API}?resource=leads&format=csv${showFilter ? `&show=${encodeURIComponent(showFilter)}` : ''}`;
  const setupError = showsQ.error as (Error & { setup?: boolean }) | null;

  return (
    <ProtectedRoute>
      <AdminLayout>
        <div className="max-w-7xl mx-auto">
          <div className="mb-8">
            <h1 className="text-3xl font-bold text-luxury-gray-900 mb-2">Trade-Show Leads</h1>
            <p className="text-luxury-gray-600">
              Set up a show, send staff the booth link, and every lead lands in the master list below.
            </p>
          </div>

          {setupError && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-5 mb-6">
              <p className="font-semibold mb-1">{setupError.setup ? 'One-time setup needed' : 'Could not load shows'}</p>
              <p className="text-sm">{setupError.message}</p>
            </div>
          )}

          {showsQ.isSuccess && !showsQ.data.smtp_configured && (
            <p className="text-sm bg-luxury-cream rounded-lg p-3 mb-6 text-luxury-gray-700">
              Email (SMTP) is not configured, so visitor guide emails will be skipped and recorded on the lead.
            </p>
          )}

          {/* ---- Shows ---- */}
          <section className="mb-10">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl font-semibold">Shows</h2>
              {!formFor && showsQ.isSuccess && (
                <button type="button" className="btn-primary flex items-center gap-2" onClick={() => setFormFor({ initial: EMPTY_SHOW, code: null })}>
                  <Plus className="w-4 h-4" /> New show
                </button>
              )}
            </div>

            {formFor && (
              <ShowForm
                key={formFor.code ?? 'new'}
                initial={formFor.initial}
                editingCode={formFor.code}
                onClose={() => setFormFor(null)}
              />
            )}

            {showsQ.isLoading ? (
              <p className="text-luxury-gray-600">Loading shows…</p>
            ) : showsQ.isSuccess && shows.length === 0 ? (
              <div className="bg-white rounded-lg shadow-luxury p-8 text-center text-luxury-gray-600">
                No shows yet. Create one to get its booth links.
              </div>
            ) : (
              <div className="space-y-4">
                {shows.map((s) => {
                  const st = showStatus(s);
                  return (
                    <div key={s.code} className="bg-white rounded-lg shadow-luxury p-5">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="font-semibold text-lg">{s.name}</h3>
                            <span className="text-xs font-mono bg-luxury-cream px-2 py-0.5 rounded">{s.code}</span>
                            <span className={`text-xs px-2 py-0.5 rounded-full ${st.cls}`}>{st.label}</span>
                          </div>
                          <p className="text-sm text-luxury-gray-600 mt-1">
                            {s.start_date === s.end_date ? s.start_date : `${s.start_date} to ${s.end_date}`}
                            {s.location ? ` · ${s.location}` : ''} · {s.lead_count} lead{s.lead_count === 1 ? '' : 's'}
                            {s.ack_email ? ' · guide emails on' : ''}
                          </p>
                        </div>
                        <div className="flex gap-2 flex-wrap">
                          <button type="button" className={`${SMALL_BTN} flex items-center gap-1`} onClick={() => setLinksFor(linksFor === s.code ? null : s.code)}>
                            <QrCode className="w-4 h-4" /> Booth links
                          </button>
                          <button
                            type="button"
                            className={SMALL_BTN}
                            onClick={() =>
                              setFormFor({
                                code: s.code,
                                initial: {
                                  code: s.code,
                                  name: s.name,
                                  location: s.location,
                                  start_date: s.start_date,
                                  end_date: s.end_date,
                                  active: s.active,
                                  ack_email: s.ack_email,
                                  notes: s.notes,
                                },
                              })
                            }
                          >
                            Edit
                          </button>
                          <button type="button" className={SMALL_BTN} onClick={() => setShowFilter(s.code)}>
                            View leads
                          </button>
                        </div>
                      </div>
                      {linksFor === s.code && <LinksPanel show={s} onClose={() => setLinksFor(null)} />}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* ---- Master list ---- */}
          {showsQ.isSuccess && (
            <section>
              <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
                <h2 className="text-xl font-semibold">
                  Master lead list <span className="text-luxury-gray-500 font-normal text-base">({filtered.length} of {leads.length})</span>
                </h2>
                <a href={csvHref} className={`${SMALL_BTN} flex items-center gap-2`}>
                  <Download className="w-4 h-4" /> Export CSV{showFilter ? ` (${showFilter})` : ' (all shows)'}
                </a>
              </div>

              <div className="bg-white rounded-lg shadow-luxury p-4 mb-4 grid grid-cols-1 md:grid-cols-4 gap-3">
                <select className={FIELD} value={showFilter} onChange={(e) => setShowFilter(e.target.value)} aria-label="Filter by show">
                  <option value="">All shows</option>
                  {shows.map((s) => (
                    <option key={s.code} value={s.code}>{s.name}</option>
                  ))}
                </select>
                <select className={FIELD} value={segmentFilter} onChange={(e) => setSegmentFilter(e.target.value)} aria-label="Filter by type">
                  <option value="">All types</option>
                  {SEGMENTS.map((s) => (
                    <option key={s} value={s}>{SEGMENT_LABELS[s]}</option>
                  ))}
                </select>
                <select className={FIELD} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter by status">
                  <option value="">All statuses</option>
                  {DISPOSITIONS.map((d) => (
                    <option key={d} value={d}>{DISPOSITION_LABELS[d]}</option>
                  ))}
                </select>
                <input className={FIELD} placeholder="Search name, company, email…" value={search} onChange={(e) => setSearch(e.target.value)} />
              </div>

              {leadsQ.data?.errors && leadsQ.data.errors.length > 0 && (
                <p className="text-sm text-red-700 mb-3">
                  {leadsQ.data.errors.length} stored lead(s) could not be read. Check that BOOTH_ENC_KEY has not changed.
                </p>
              )}

              {leadsQ.isLoading ? (
                <p className="text-luxury-gray-600">Loading leads…</p>
              ) : filtered.length === 0 ? (
                <div className="bg-white rounded-lg shadow-luxury p-8 text-center text-luxury-gray-600">No leads match.</div>
              ) : (
                <div className="bg-white rounded-lg shadow-luxury overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-luxury-cream border-b border-luxury-sand text-left">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Contact</th>
                        <th className="px-4 py-3 font-semibold">Show</th>
                        <th className="px-4 py-3 font-semibold">Type / interest</th>
                        <th className="px-4 py-3 font-semibold">Timeline</th>
                        <th className="px-4 py-3 font-semibold">Status</th>
                        <th className="px-4 py-3 font-semibold">Captured</th>
                        <th className="px-4 py-3" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-luxury-sand">
                      {filtered.map((l) => (
                        <Fragment key={l.lead_id}>
                          <tr className="hover:bg-luxury-cream/40 align-top">
                            <td className="px-4 py-3">
                              <button
                                type="button"
                                className="font-medium text-left text-luxury-gray-900 hover:text-primary"
                                onClick={() => {
                                  setOpenLead(openLead === l.lead_id ? null : l.lead_id);
                                  setNoteDraft(l.notes_internal);
                                }}
                              >
                                {l.name}
                              </button>
                              {l.company && <p className="text-luxury-gray-600">{l.company}</p>}
                              {l.email && (
                                <a href={`mailto:${l.email}`} className="text-primary flex items-center gap-1">
                                  <Mail className="w-3 h-3" /> {l.email}
                                </a>
                              )}
                              {l.phone_raw && (
                                <a href={`tel:${l.phone || l.phone_raw}`} className="text-luxury-gray-600 flex items-center gap-1">
                                  <Phone className="w-3 h-3" /> {l.phone_raw}
                                </a>
                              )}
                              {l.spam_reason && <span className="text-xs text-red-700">Quarantined: {l.spam_reason}</span>}
                            </td>
                            <td className="px-4 py-3 font-mono text-xs">{l.event_code}</td>
                            <td className="px-4 py-3">
                              <p>{SEGMENT_LABELS[l.segment]}</p>
                              <p className="text-luxury-gray-500">{l.interests.map((i) => INTEREST_LABELS[i]).join(', ')}</p>
                            </td>
                            <td className="px-4 py-3">{TIMELINE_LABELS[l.timeline]}</td>
                            <td className="px-4 py-3">
                              <select
                                aria-label={`Status for ${l.name}`}
                                className={`rounded-full px-2 py-1 text-xs font-medium border-0 ${DISPOSITION_CLS[l.disposition]}`}
                                value={l.disposition}
                                onChange={(e) =>
                                  updateLead.mutate({ event_code: l.event_code, lead_id: l.lead_id, disposition: e.target.value as LeadDisposition })
                                }
                              >
                                {DISPOSITIONS.map((d) => (
                                  <option key={d} value={d}>{DISPOSITION_LABELS[d]}</option>
                                ))}
                              </select>
                              {l.touch_count > 0 && (
                                <p className="text-xs text-luxury-gray-500 mt-1">{l.touch_count} follow-up{l.touch_count === 1 ? '' : 's'}</p>
                              )}
                            </td>
                            <td className="px-4 py-3 text-luxury-gray-600">
                              <p>{l.booth_day}</p>
                              <p className="text-xs">{l.capture_mode === 'self' ? 'Kiosk' : l.staff_initials || 'Staff'}</p>
                            </td>
                            <td className="px-4 py-3">
                              <button
                                type="button"
                                className="p-2 text-red-600 hover:bg-red-50 rounded"
                                aria-label={`Delete ${l.name}`}
                                onClick={() => {
                                  if (window.confirm(`Delete the lead for ${l.name}? This cannot be undone.`)) removeLead.mutate(l);
                                }}
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </td>
                          </tr>
                          {openLead === l.lead_id && (
                            <tr className="bg-luxury-cream/40">
                              <td colSpan={7} className="px-4 py-4">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                  <div className="space-y-1 text-sm">
                                    {l.title && <p><span className="text-luxury-gray-500">Title:</span> {l.title}</p>}
                                    {l.zip && <p><span className="text-luxury-gray-500">ZIP:</span> {l.zip}</p>}
                                    {l.scope_note && <p><span className="text-luxury-gray-500">Project:</span> {l.scope_note}</p>}
                                    <p><span className="text-luxury-gray-500">Show:</span> {l.event_name}</p>
                                    {l.card_photo_urls.map((url) => (
                                      <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="inline-block mr-2">
                                        <img src={url} alt={`Business card for ${l.name}`} className="h-24 w-40 object-cover rounded border border-luxury-sand" />
                                      </a>
                                    ))}
                                    {l.photo_dropped && (
                                      <p className="text-xs text-luxury-gray-500">A card photo was taken but could not be kept.</p>
                                    )}
                                    <p>
                                      <span className="text-luxury-gray-500">Guide email:</span>{' '}
                                      {l.ack_sent_at ? `sent ${new Date(l.ack_sent_at).toLocaleString()}` : l.ack_error || (l.consent_email ? 'not sent' : 'no consent')}
                                    </p>
                                    {l.last_touch_at && (
                                      <p><span className="text-luxury-gray-500">Last follow-up:</span> {new Date(l.last_touch_at).toLocaleString()}</p>
                                    )}
                                  </div>
                                  <div>
                                    <label className="block text-sm font-medium mb-1" htmlFor={`notes-${l.lead_id}`}>Internal notes</label>
                                    <textarea id={`notes-${l.lead_id}`} rows={3} className={FIELD} value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} />
                                    <div className="flex gap-3 mt-2 flex-wrap">
                                      <button
                                        type="button"
                                        className={SMALL_PRIMARY}
                                        onClick={() => updateLead.mutate({ event_code: l.event_code, lead_id: l.lead_id, notes_internal: noteDraft })}
                                      >
                                        Save notes
                                      </button>
                                      <button
                                        type="button"
                                        className={SMALL_BTN}
                                        onClick={() => updateLead.mutate({ event_code: l.event_code, lead_id: l.lead_id, log_touch: true })}
                                      >
                                        Log a follow-up
                                      </button>
                                      {l.email && l.consent_email && (
                                        <button
                                          type="button"
                                          className={SMALL_BTN}
                                          disabled={updateLead.isPending}
                                          onClick={() => {
                                            if (l.ack_sent_at && !window.confirm(`The guide was already sent to ${l.email}. Send it again?`)) return;
                                            updateLead.mutate({ event_code: l.event_code, lead_id: l.lead_id, send_ack: true });
                                          }}
                                        >
                                          {l.ack_sent_at ? 'Resend guide email' : 'Send guide email'}
                                        </button>
                                      )}
                                      {l.spam_reason && (
                                        <button
                                          type="button"
                                          className={SMALL_BTN}
                                          onClick={() => updateLead.mutate({ event_code: l.event_code, lead_id: l.lead_id, clear_spam: true })}
                                        >
                                          Not spam
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </div>
      </AdminLayout>
    </ProtectedRoute>
  );
}
