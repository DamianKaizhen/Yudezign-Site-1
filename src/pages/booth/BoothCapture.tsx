import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SEGMENTS,
  INTERESTS,
  TIMELINES,
  SOURCES,
  SEGMENT_LABELS,
  INTEREST_LABELS,
  TIMELINE_LABELS,
  SOURCE_LABELS,
  type BoothShowInfo,
  type CaptureMode,
  type LeadInterest,
  type LeadSegment,
  type LeadSource,
  type LeadTimeline,
} from '../../types/lead';

/**
 * /booth — trade-show lead capture.
 *
 * Opened from a per-show link made in the admin (/booth?k=<token>). The token
 * is kept on the device, so staff open the link once. Every lead goes into a
 * queue in localStorage first and is uploaded from there, so a lead typed on
 * bad expo Wi-Fi is never lost: the queue retries every 20 seconds and when the
 * phone comes back online. Uploads are idempotent on lead_id, so retrying is
 * always safe.
 *
 * Staff mode: full form, staff initials, internal notes.
 * Kiosk mode (visitor fills it in): shorter form, explicit email consent, and a
 * thank-you screen that resets for the next visitor.
 */

const TOKEN_KEY = 'yudezign_booth_token';
const QUEUE_KEY = 'yudezign_booth_queue_v1';
const INITIALS_KEY = 'yudezign_booth_initials';
const SHOW_KEY = 'yudezign_booth_show';
const APP_VERSION = 'booth-2026.12';
const RETRY_MS = 20_000;
const REQUEST_TIMEOUT_MS = 20_000;

/** Same loose check as the server, so a typo is caught before the visitor walks away. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** fetch that gives up, so a hung request on expo Wi-Fi can't stall the queue. */
async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

interface FormState {
  name: string;
  company: string;
  title: string;
  email: string;
  phone_raw: string;
  zip: string;
  segment: LeadSegment | '';
  interests: LeadInterest[];
  timeline: LeadTimeline | '';
  source: LeadSource | '';
  source_note: string;
  scope_note: string;
  notes_internal: string;
  consent_email: boolean;
  website: string; // honeypot
  /** Card photo waiting to upload, as a shrunk JPEG data URL. */
  photo: string;
  /** Card photo already uploaded (when fixing a lead that failed). */
  photo_urls: string[];
}

interface QueueItem {
  payload: Record<string, unknown>;
  /** The link the lead was captured under. Leads always upload to their own show. */
  token?: string;
  show_code?: string;
  queued_at: number;
  attempts: number;
  status: 'pending' | 'failed';
  /** Card photo not uploaded yet (data URL). Cleared once it has a URL. */
  photo?: string;
  error?: string;
  field?: string;
}

type LinkState =
  | { kind: 'loading' }
  | { kind: 'no-token' }
  | { kind: 'invalid'; message: string }
  | { kind: 'closed'; message: string; show?: BoothShowInfo }
  | { kind: 'ready'; mode: CaptureMode; show: BoothShowInfo; offline?: boolean };

const EMPTY_FORM: FormState = {
  name: '',
  company: '',
  title: '',
  email: '',
  phone_raw: '',
  zip: '',
  segment: '',
  interests: [],
  timeline: '',
  source: '',
  source_note: '',
  scope_note: '',
  notes_internal: '',
  consent_email: false,
  website: '',
  photo: '',
  photo_urls: [],
};

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Returns false when the phone's storage is full or blocked. */
function save(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    /* storage full or blocked — the in-memory queue still works this session */
    return false;
  }
}

/** Shrink a camera photo to a ~1600px JPEG data URL (roughly 150-300 KB). */
async function shrinkPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that photo'));
      el.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not read that photo');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.72);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function localDate(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function newId(): string {
  const c: Crypto = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  // Fallback v4 for old browsers.
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export default function BoothCapture() {
  const [token, setToken] = useState<string>('');
  const [link, setLink] = useState<LinkState>({ kind: 'loading' });
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [initials, setInitials] = useState<string>(() => load(INITIALS_KEY, ''));
  const [queue, setQueue] = useState<QueueItem[]>(() => load<QueueItem[]>(QUEUE_KEY, []));
  const [formError, setFormError] = useState<string>('');
  const [flash, setFlash] = useState<string>('');
  const [thanks, setThanks] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const flushing = useRef(false);
  const queueRef = useRef(queue);

  const updateQueue = useCallback((next: QueueItem[]): boolean => {
    queueRef.current = next;
    setQueue(next);
    return save(QUEUE_KEY, next);
  }, []);

  // Another tab on this phone changed the queue: adopt it rather than overwrite it.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== QUEUE_KEY) return;
      const next = load<QueueItem[]>(QUEUE_KEY, []);
      queueRef.current = next;
      setQueue(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // ---- Token from the link, kept on the device ----------------------------
  useEffect(() => {
    document.title = 'YuDeZign Booth';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);

    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('k')?.trim() || '';
    let t = '';
    try {
      t = fromUrl || localStorage.getItem(TOKEN_KEY) || '';
      if (fromUrl) localStorage.setItem(TOKEN_KEY, fromUrl);
    } catch {
      t = fromUrl;
    }
    if (fromUrl) window.history.replaceState(null, '', '/booth');
    setToken(t);
    if (!t) setLink({ kind: 'no-token' });
    return () => {
      document.head.removeChild(meta);
    };
  }, []);

  // ---- Which show is this link for? ----------------------------------------
  const checkLink = useCallback(async (t: string) => {
    try {
      const res = await fetchWithTimeout('/api/booth', { headers: { 'X-Booth-Token': t } });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.success) {
        save(SHOW_KEY, { token: t, mode: body.mode, show: body.show });
        setLink({ kind: 'ready', mode: body.mode, show: body.show });
        return;
      }
      if (res.status === 401 || res.status === 403) {
        setLink({ kind: 'invalid', message: body.error || 'This booth link is not valid.' });
        return;
      }
      if (res.status === 503 && body.show) {
        // Genuinely closed: the server told us which show and why.
        setLink({ kind: 'closed', message: body.error || 'Lead capture is closed.', show: body.show });
        return;
      }
      // Any other server trouble: keep capturing on the saved show if we have it.
      throw new Error(`HTTP ${res.status}`);
    } catch {
      // Offline at start-up: carry on with the show we saw last time.
      const cached = load<{ token?: string; mode: CaptureMode; show: BoothShowInfo } | null>(SHOW_KEY, null);
      if (cached && (!cached.token || cached.token === t)) {
        setLink({ kind: 'ready', mode: cached.mode, show: cached.show, offline: true });
      }
      else setLink({ kind: 'closed', message: 'No connection. Connect once to load the show, then capture works offline.' });
    }
  }, []);

  useEffect(() => {
    if (token) checkLink(token);
  }, [token, checkLink]);

  // ---- Upload the queue ----------------------------------------------------
  const flush = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    try {
      for (const item of [...queueRef.current]) {
        if (item.status !== 'pending') continue;
        const itemToken = item.token || token;
        if (!itemToken) continue;
        const id = item.payload.lead_id;

        if (item.photo) {
          let photoRes: Response;
          try {
            photoRes = await fetchWithTimeout('/api/booth?part=photo', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Booth-Token': itemToken },
              body: JSON.stringify({ lead_id: id, data: item.photo }),
            });
          } catch {
            break; // offline — try again later
          }
          const photoBody = await photoRes.json().catch(() => ({}));
          if (photoRes.ok && typeof photoBody.url === 'string') {
            item.payload = { ...item.payload, card_photo_urls: [photoBody.url] };
          } else if (photoRes.status === 400 || photoRes.status === 403) {
            // The photo will never be accepted; the lead outranks its photo.
            item.payload = { ...item.payload, photo_dropped: true };
          } else {
            if (itemToken === token) break;
            continue;
          }
          delete item.photo;
          updateQueue(queueRef.current.map((q) => (q.payload.lead_id === id ? { ...item } : q)));
        }

        const payload = {
          ...item.payload,
          client_meta: {
            ...(item.payload.client_meta as object),
            queued_ms: Date.now() - item.queued_at,
            attempts: item.attempts,
          },
        };
        let res: Response;
        try {
          res = await fetchWithTimeout('/api/booth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Booth-Token': itemToken },
            body: JSON.stringify(payload),
          });
        } catch {
          break; // offline or timed out — try again later
        }
        const body = await res.json().catch(() => ({}));
        if (res.ok) {
          updateQueue(queueRef.current.filter((q) => q.payload.lead_id !== id));
        } else if (res.status === 400) {
          updateQueue(
            queueRef.current.map((q) =>
              q.payload.lead_id === id
                ? { ...q, status: 'failed', error: body.error || 'Rejected', field: body.field }
                : q
            )
          );
        } else {
          updateQueue(
            queueRef.current.map((q) =>
              q.payload.lead_id === id ? { ...q, attempts: q.attempts + 1 } : q
            )
          );
          if (res.status === 401 || res.status === 403) {
            if (itemToken === token) {
              setLink({ kind: 'invalid', message: body.error || 'This booth link is not valid.' });
              break;
            }
            // An older show's link that no longer works: flag that lead, carry on.
            updateQueue(
              queueRef.current.map((q) =>
                q.payload.lead_id === id
                  ? { ...q, status: 'failed', error: `The link for ${q.show_code || 'its show'} no longer works. Call the office.` }
                  : q
              )
            );
            continue;
          }
          if (itemToken !== token) continue; // another show closed/busy; try the rest
          break; // closed / busy / server trouble — keep everything queued
        }
      }
    } finally {
      flushing.current = false;
    }
  }, [token, updateQueue]);

  // Runs even without a current link: queued leads carry their own show's link.
  useEffect(() => {
    flush();
    const timer = window.setInterval(flush, RETRY_MS);
    window.addEventListener('online', flush);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', flush);
    };
  }, [token, flush]);

  // ---- Form ----------------------------------------------------------------
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const toggleInterest = (i: LeadInterest) =>
    setForm((f) => ({
      ...f,
      interests: f.interests.includes(i) ? f.interests.filter((x) => x !== i) : [...f.interests, i],
    }));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (link.kind !== 'ready') return;
    const mode = link.mode;
    if (!form.name.trim()) return setFormError('Name is required.');
    if (!form.email.trim() && !form.phone_raw.trim()) {
      return setFormError('Add an email or a phone number so we can follow up.');
    }
    if (form.email.trim() && !EMAIL_RE.test(form.email.trim())) {
      return setFormError('That email address looks wrong. Check it, or clear it and add a phone number.');
    }
    if (mode === 'staff' && !initials.trim()) return setFormError('Add your initials (top of the form).');
    setFormError('');

    const today = localDate();
    const payload: Record<string, unknown> = {
      lead_id: editingId || newId(),
      captured_at: new Date().toISOString(),
      booth_day: link.show.days.includes(today) ? today : link.show.days[0],
      capture_mode: mode,
      staff_initials: mode === 'staff' ? initials.trim().toUpperCase() : '',
      name: form.name,
      company: form.company,
      title: form.title,
      email: form.email,
      phone_raw: form.phone_raw,
      zip: form.zip,
      segment: form.segment || undefined,
      interests: form.interests,
      timeline: form.timeline || undefined,
      source: form.source || undefined,
      source_note: form.source_note,
      scope_note: form.scope_note,
      notes_internal: mode === 'staff' ? form.notes_internal : '',
      consent_email: mode === 'self' ? form.consent_email : true,
      website: form.website,
      card_photo_urls: mode === 'staff' ? form.photo_urls : [],
      photo_dropped: false,
      client_meta: {
        user_agent: navigator.userAgent.slice(0, 300),
        tz_offset_min: new Date().getTimezoneOffset(),
        app_version: APP_VERSION,
      },
    };

    const item: QueueItem = {
      payload,
      token,
      show_code: link.show.code,
      queued_at: Date.now(),
      attempts: 0,
      status: 'pending',
    };
    if (mode === 'staff' && form.photo) item.photo = form.photo;
    const others = queueRef.current.filter((q) => q.payload.lead_id !== payload.lead_id);
    let photoNote = '';
    if (!updateQueue([...others, item]) && item.photo) {
      // Phone storage is full: keep the lead, let the photo go.
      delete item.photo;
      item.payload = { ...item.payload, photo_dropped: true };
      updateQueue([...others, item]);
      photoNote = ' (phone storage full, photo not kept)';
    }
    setEditingId(null);
    setForm(EMPTY_FORM);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (mode === 'self') {
      setThanks(true);
      window.setTimeout(() => setThanks(false), 6000);
    } else {
      setFlash(`Saved ${String(payload.name)}${photoNote}`);
      window.setTimeout(() => setFlash(''), 2500);
    }
    window.setTimeout(flush, 50);
  };

  const editFailed = (item: QueueItem) => {
    const dirty = JSON.stringify(form) !== JSON.stringify(EMPTY_FORM);
    if (dirty && !window.confirm('The form has unsaved typing. Replace it with this lead?')) return;
    const p = item.payload as Record<string, unknown>;
    setForm({
      ...EMPTY_FORM,
      name: String(p.name ?? ''),
      company: String(p.company ?? ''),
      title: String(p.title ?? ''),
      email: String(p.email ?? ''),
      phone_raw: String(p.phone_raw ?? ''),
      zip: String(p.zip ?? ''),
      segment: (p.segment as LeadSegment) || '',
      interests: (p.interests as LeadInterest[]) || [],
      timeline: (p.timeline as LeadTimeline) || '',
      source: (p.source as LeadSource) || '',
      source_note: String(p.source_note ?? ''),
      scope_note: String(p.scope_note ?? ''),
      notes_internal: String(p.notes_internal ?? ''),
      consent_email: p.consent_email === true,
      photo: item.photo || '',
      photo_urls: Array.isArray(p.card_photo_urls) ? (p.card_photo_urls as string[]) : [],
    });
    // The lead stays in the queue (as "needs fixing") until it is saved again
    // under the same lead_id, so leaving the page loses nothing.
    setEditingId(String(p.lead_id));
    setFormError(item.error ? `Fix and save again: ${item.error}` : '');
    setShowQueue(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const removeQueued = (item: QueueItem) => {
    if (window.confirm(`Delete the unsent lead for ${String(item.payload.name)}? This cannot be undone.`)) {
      updateQueue(queueRef.current.filter((q) => q !== item));
    }
  };

  const pending = queue.filter((q) => q.status === 'pending').length;
  const failed = queue.filter((q) => q.status === 'failed').length;

  // ---- Screens -------------------------------------------------------------
  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-[#f8f6f3] text-[#1a1a1a]">
      <header className="bg-[#0f4c3a] text-white px-4 py-3 sticky top-0 z-10 shadow">
        <div className="max-w-xl mx-auto flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-widest text-[#d4a574]">YuDeZign booth</p>
            <p className="font-semibold truncate">
              {link.kind === 'ready' ? link.show.name : 'Lead capture'}
            </p>
          </div>
          {link.kind === 'ready' && link.mode === 'staff' && (
            <button
              type="button"
              onClick={() => setShowQueue((s) => !s)}
              className={`shrink-0 rounded-full px-3 py-1 text-sm font-medium ${
                failed ? 'bg-red-500' : pending ? 'bg-[#d4a574] text-[#1a1a1a]' : 'bg-white/15'
              }`}
            >
              {failed ? `${failed} need fixing` : pending ? `${pending} to upload` : 'All uploaded'}
            </button>
          )}
        </div>
      </header>
      <main className="max-w-xl mx-auto px-4 py-5">{children}</main>
    </div>
  );

  if (link.kind === 'loading') return shell(<p className="text-center py-16">Loading…</p>);

  if (link.kind === 'no-token' || link.kind === 'invalid') {
    return shell(
      <div className="bg-white rounded-lg p-6 shadow text-center">
        <h1 className="text-xl font-semibold mb-2">Booth link needed</h1>
        <p className="text-gray-600">
          {link.kind === 'invalid'
            ? link.message
            : 'Open the staff or kiosk link for your show. You can find it in the admin under Trade-show leads.'}
        </p>
        {queue.length > 0 && (
          <p className="mt-4 text-sm text-red-700">
            {queue.length} lead(s) are still saved on this phone. Open the correct link and they will upload.
          </p>
        )}
      </div>
    );
  }

  if (link.kind === 'closed') {
    return shell(
      <div className="bg-white rounded-lg p-6 shadow text-center">
        <h1 className="text-xl font-semibold mb-2">Capture is closed</h1>
        <p className="text-gray-600">{link.message}</p>
        {queue.length > 0 && (
          <p className="mt-4 text-sm text-red-700">
            {queue.length} lead(s) are still saved on this phone and will upload when capture is open.
          </p>
        )}
        <button
          type="button"
          onClick={() => token && checkLink(token)}
          className="mt-5 rounded-lg bg-[#0f4c3a] text-white px-5 py-3 font-medium"
        >
          Check again
        </button>
      </div>
    );
  }

  const mode = link.mode;

  if (thanks) {
    return shell(
      <div className="bg-white rounded-lg p-8 shadow text-center">
        <h1 className="text-2xl font-semibold mb-3 text-[#0f4c3a]">Thank you!</h1>
        <p className="text-gray-700">
          We will be in touch soon. Enjoy the rest of {link.show.name}.
        </p>
        <button
          type="button"
          onClick={() => setThanks(false)}
          className="mt-6 rounded-lg bg-[#0f4c3a] text-white px-5 py-3 font-medium"
        >
          Next visitor
        </button>
      </div>
    );
  }

  const input =
    'w-full rounded-lg border border-gray-300 bg-white px-3 py-3 text-base focus:border-[#0f4c3a] focus:outline-none focus:ring-2 focus:ring-[#0f4c3a]/30';
  const labelCls = 'block text-sm font-medium text-gray-700 mb-1';
  const chip = (on: boolean) =>
    `rounded-full border px-3 py-2 text-sm font-medium ${
      on ? 'bg-[#0f4c3a] border-[#0f4c3a] text-white' : 'bg-white border-gray-300 text-gray-800'
    }`;

  return shell(
    <>
      {link.offline && (
        <p className="mb-4 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900">
          Offline. Leads are saved on this phone and upload when the connection returns.
        </p>
      )}

      {showQueue && mode === 'staff' && (
        <section className="mb-5 bg-white rounded-lg shadow p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-semibold">On this phone</h2>
            <button type="button" onClick={flush} className="text-sm text-[#0f4c3a] font-medium">
              Upload now
            </button>
          </div>
          {queue.length === 0 ? (
            <p className="text-sm text-gray-600">Everything has uploaded.</p>
          ) : (
            <ul className="divide-y">
              {queue.map((item) => (
                <li key={String(item.payload.lead_id)} className="py-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium truncate">
                      {String(item.payload.name)}
                      {item.show_code && link.kind === 'ready' && item.show_code !== link.show.code && (
                        <span className="ml-2 text-xs font-normal text-gray-500">({item.show_code})</span>
                      )}
                      {editingId === item.payload.lead_id && (
                        <span className="ml-2 text-xs font-normal text-amber-700">being fixed</span>
                      )}
                    </p>
                    <p className={`text-xs ${item.status === 'failed' ? 'text-red-700' : 'text-gray-500'}`}>
                      {item.status === 'failed' ? item.error : `Waiting to upload (${item.attempts} tries)`}
                    </p>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    {item.status === 'failed' && (
                      <button type="button" onClick={() => editFailed(item)} className="text-sm text-[#0f4c3a] font-medium">
                        Fix
                      </button>
                    )}
                    <button type="button" onClick={() => removeQueued(item)} className="text-sm text-red-700">
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {flash && (
        <p className="mb-4 rounded-lg bg-green-50 border border-green-200 px-3 py-2 text-sm text-green-900" role="status">
          {flash}
        </p>
      )}

      <form onSubmit={submit} className="space-y-5" noValidate>
        {mode === 'self' ? (
          <p className="text-gray-700">
            Leave your details and we will send you our guide and follow up about your project.
          </p>
        ) : (
          <div>
            <label className={labelCls} htmlFor="initials">Your initials</label>
            <input
              id="initials"
              className={`${input.replace('w-full', 'w-28')} uppercase`}
              maxLength={4}
              value={initials}
              onChange={(e) => {
                setInitials(e.target.value);
                save(INITIALS_KEY, e.target.value);
              }}
            />
          </div>
        )}

        <div className="bg-white rounded-lg shadow p-4 space-y-4">
          <div>
            <label className={labelCls} htmlFor="name">Name *</label>
            <input id="name" className={input} autoComplete="name" value={form.name} onChange={(e) => set('name', e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="email">Email</label>
            <input id="email" type="email" inputMode="email" autoComplete="email" className={input} value={form.email} onChange={(e) => set('email', e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="phone">Phone</label>
            <input id="phone" type="tel" inputMode="tel" autoComplete="tel" className={input} value={form.phone_raw} onChange={(e) => set('phone_raw', e.target.value)} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelCls} htmlFor="company">Company</label>
              <input id="company" className={input} autoComplete="organization" value={form.company} onChange={(e) => set('company', e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="zip">ZIP code</label>
              <input id="zip" inputMode="numeric" autoComplete="postal-code" className={input} value={form.zip} onChange={(e) => set('zip', e.target.value)} />
            </div>
          </div>
          {mode === 'staff' && (
            <div>
              <label className={labelCls} htmlFor="title">Job title</label>
              <input id="title" className={input} value={form.title} onChange={(e) => set('title', e.target.value)} />
            </div>
          )}
          {mode === 'staff' && (
            <div>
              <p className={labelCls}>Business card</p>
              {form.photo || form.photo_urls.length > 0 ? (
                <div className="flex items-center gap-3">
                  <img
                    src={form.photo || form.photo_urls[0]}
                    alt="Business card"
                    className="h-20 w-32 object-cover rounded border border-gray-300"
                  />
                  <button
                    type="button"
                    className="text-sm text-red-700"
                    onClick={() => setForm((f) => ({ ...f, photo: '', photo_urls: [] }))}
                  >
                    Remove photo
                  </button>
                </div>
              ) : (
                <label className="inline-flex items-center gap-2 rounded-lg border border-[#0f4c3a] px-4 py-3 text-[#0f4c3a] font-medium cursor-pointer">
                  Take a photo of their card
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      try {
                        const photo = await shrinkPhoto(file);
                        setForm((f) => ({ ...f, photo }));
                      } catch (err) {
                        setFormError(err instanceof Error ? err.message : 'Could not read that photo');
                      }
                    }}
                  />
                </label>
              )}
            </div>
          )}
        </div>

        <fieldset className="bg-white rounded-lg shadow p-4">
          <legend className="sr-only">Who are they</legend>
          <p className={labelCls}>{mode === 'self' ? 'I am a…' : 'Who are they?'}</p>
          <div className="flex flex-wrap gap-2">
            {SEGMENTS.map((s) => (
              <button type="button" key={s} className={chip(form.segment === s)} aria-pressed={form.segment === s} onClick={() => set('segment', form.segment === s ? '' : s)}>
                {SEGMENT_LABELS[s]}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="bg-white rounded-lg shadow p-4">
          <legend className="sr-only">Interested in</legend>
          <p className={labelCls}>Interested in</p>
          <div className="flex flex-wrap gap-2">
            {INTERESTS.map((i) => (
              <button type="button" key={i} className={chip(form.interests.includes(i))} aria-pressed={form.interests.includes(i)} onClick={() => toggleInterest(i)}>
                {INTEREST_LABELS[i]}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="bg-white rounded-lg shadow p-4">
          <legend className="sr-only">Timeline</legend>
          <p className={labelCls}>Timeline</p>
          <div className="flex flex-wrap gap-2">
            {TIMELINES.map((t) => (
              <button type="button" key={t} className={chip(form.timeline === t)} aria-pressed={form.timeline === t} onClick={() => set('timeline', form.timeline === t ? '' : t)}>
                {TIMELINE_LABELS[t]}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="bg-white rounded-lg shadow p-4 space-y-4">
          <div>
            <label className={labelCls} htmlFor="scope">
              {mode === 'self' ? 'Tell us about your project' : 'What are they working on?'}
            </label>
            <textarea id="scope" rows={3} className={input} value={form.scope_note} onChange={(e) => set('scope_note', e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="source">How did they hear about us?</label>
            <select id="source" className={input} value={form.source} onChange={(e) => set('source', e.target.value as LeadSource | '')}>
              <option value="">—</option>
              {SOURCES.map((s) => (
                <option key={s} value={s}>{SOURCE_LABELS[s]}</option>
              ))}
            </select>
          </div>
          {mode === 'staff' && (
            <div>
              <label className={labelCls} htmlFor="notes">Internal notes (not sent to them)</label>
              <textarea id="notes" rows={2} className={input} value={form.notes_internal} onChange={(e) => set('notes_internal', e.target.value)} />
            </div>
          )}
          {mode === 'self' && (
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1 h-5 w-5" checked={form.consent_email} onChange={(e) => set('consent_email', e.target.checked)} />
              <span>Yes, YuDeZign may email me the guide and follow up about my project.</span>
            </label>
          )}
          {/* Honeypot: hidden from people, filled by bots. */}
          <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
            <label>
              Website
              <input tabIndex={-1} autoComplete="off" value={form.website} onChange={(e) => set('website', e.target.value)} />
            </label>
          </div>
        </div>

        {formError && (
          <p className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800" role="alert">
            {formError}
          </p>
        )}

        <button type="submit" className="w-full rounded-lg bg-[#0f4c3a] text-white py-4 text-lg font-semibold shadow active:scale-[0.99]">
          {mode === 'self' ? 'Send' : 'Save lead'}
        </button>
      </form>
    </>
  );
}
