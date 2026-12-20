// Google Calendar sync for days off.
//
// Each agent connects their own Google Calendar once (OAuth, offline access).
// After that, every approved day off becomes an "Out of office" event on their
// primary calendar, and the event is removed if the day is rejected or deleted.
//
// Routes (single function, deployed with verify_jwt = false; auth is checked here):
//   POST {action:'start', returnTo, timezone}  (user JWT)  -> { url } to send the browser to Google
//   GET  ?code=…&state=…                        (Google)    -> stores the refresh token, backfills, redirects back to the app
//   POST {action:'status'}                      (user JWT)  -> { connected, email, lastError }
//   POST {action:'disconnect'}                  (user JWT)  -> revokes the token and forgets it
//   POST {action:'sync', time_off_id, user_id}  (x-gcal-secret, from the time_offs trigger) -> reconcile one day off
//
// The sync is stateless: the Google event id is derived from the time_off id,
// so creating is idempotent and deleting needs no lookup table.
//
// Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (edge function secrets).
// The trigger authenticates with the vault secret 'gcal_internal_secret', which this
// function reads through the service-role-only RPC gcal_internal_secret(); it also
// signs the OAuth state with it.

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') ?? '';
const CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '';
const REDIRECT_URI = `${SUPABASE_URL}/functions/v1/gcal`;
const SCOPES = 'openid email https://www.googleapis.com/auth/calendar.events';
const DEFAULT_APP = 'https://shift-scheduler-g9tq.vercel.app';
const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// ---------- helpers ----------

function allowedReturn(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    const ok =
      u.origin === DEFAULT_APP ||
      (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
    return ok ? u.origin : DEFAULT_APP;
  } catch {
    return DEFAULT_APP;
  }
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

let internalSecret: string | null = null;
async function getInternalSecret(): Promise<string> {
  if (internalSecret) return internalSecret;
  const { data, error } = await admin.rpc('gcal_internal_secret');
  if (error || !data) throw new Error('gcal_internal_secret is not set in the vault');
  internalSecret = data as string;
  return internalSecret;
}

async function hmac(data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(await getInternalSecret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))));
}

async function signState(payload: Record<string, unknown>): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await hmac(body)}`;
}

async function readState(state: string): Promise<{ u: string; r: string; tz: string; exp: number } | null> {
  const [body, sig] = state.split('.');
  if (!body || !sig || (await hmac(body)) !== sig) return null;
  const p = JSON.parse(fromB64url(body));
  return p.exp > Date.now() ? p : null;
}

async function userFromRequest(req: Request): Promise<string | null> {
  const jwt = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const { data, error } = await admin.auth.getUser(jwt);
  return error ? null : data.user?.id ?? null;
}

type Link = { user_id: string; refresh_token: string; timezone: string; google_email: string | null };

async function getLink(userId: string): Promise<Link | null> {
  const { data } = await admin.from('google_calendar_links').select('user_id, refresh_token, timezone, google_email').eq('user_id', userId).maybeSingle();
  return data as Link | null;
}

async function setLinkStatus(userId: string, lastError: string | null) {
  await admin.from('google_calendar_links').update({ last_error: lastError, last_synced_at: lastError ? undefined : new Date().toISOString() }).eq('user_id', userId);
}

class ReconnectNeeded extends Error {}

const tokenCache = new Map<string, { token: string; exp: number }>();

async function accessToken(link: Link): Promise<string> {
  const hit = tokenCache.get(link.user_id);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: link.refresh_token, grant_type: 'refresh_token',
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    if (body.error === 'invalid_grant') throw new ReconnectNeeded('Google access was revoked or expired. Reconnect your calendar.');
    throw new Error(`Token refresh failed: ${body.error ?? res.status}`);
  }
  tokenCache.set(link.user_id, { token: body.access_token, exp: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

// Google event ids allow only base32hex characters (0-9, a-v); uuid hex fits.
const eventId = (timeOffId: string) => `timeoff${timeOffId.replace(/-/g, '').toLowerCase()}`;

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

type TimeOffRow = { id: string; user_id: string; date: string; status: string | null; half_day: boolean | null };

function eventBody(t: TimeOffRow, tz: string, ooo: boolean) {
  const half = !!t.half_day;
  const summary = half ? 'Out of office (half day)' : 'Out of office';
  if (!ooo) {
    // Fallback for calendars that don't support OOO events (non-Workspace accounts).
    return {
      id: eventId(t.id), status: 'confirmed', summary, transparency: 'opaque',
      start: { date: t.date }, end: { date: nextDay(t.date) },
    };
  }
  return {
    id: eventId(t.id),
    status: 'confirmed',
    eventType: 'outOfOffice',
    summary,
    start: { dateTime: `${t.date}T00:00:00`, timeZone: tz },
    end: { dateTime: `${nextDay(t.date)}T00:00:00`, timeZone: tz },
    outOfOfficeProperties: {
      // A half day only blocks part of the day, so don't decline meetings for it.
      autoDeclineMode: half ? 'declineNone' : 'declineAllConflictingInvitations',
      declineMessage: half ? '' : "I'm out of office today.",
    },
  };
}

async function gfetch(token: string, url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
}

async function upsertEvent(token: string, t: TimeOffRow, tz: string) {
  for (const ooo of [true, false]) {
    const body = JSON.stringify(eventBody(t, tz, ooo));
    let res = await gfetch(token, CAL, { method: 'POST', body });
    // 409 = an event with this id exists (possibly cancelled): overwrite and un-cancel it.
    if (res.status === 409) res = await gfetch(token, `${CAL}/${eventId(t.id)}`, { method: 'PUT', body });
    if (res.ok) return;
    const text = await res.text();
    // OOO events need a Workspace calendar; retry once as a plain all-day event.
    if (ooo && res.status === 400 && /outOfOffice|eventType/i.test(text)) continue;
    throw new Error(`Calendar API ${res.status}: ${text.slice(0, 300)}`);
  }
}

async function deleteEvent(token: string, timeOffId: string) {
  const res = await gfetch(token, `${CAL}/${eventId(timeOffId)}`, { method: 'DELETE' });
  if (res.ok || res.status === 404 || res.status === 410) return;
  throw new Error(`Calendar API ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function loadTimeOff(id: string): Promise<TimeOffRow | null> {
  const { data } = await admin.from('time_offs').select('id, user_id, date, status, half_day').eq('id', id).maybeSingle();
  return data as TimeOffRow | null;
}

const wanted = (t: TimeOffRow | null) => !!t && (t.status ?? 'approved') === 'approved';

/** Make the calendar match the current state of one time_off row. */
async function reconcile(link: Link, timeOffId: string) {
  const token = await accessToken(link);
  const row = await loadTimeOff(timeOffId);
  if (wanted(row)) {
    await upsertEvent(token, row!, link.timezone);
    // The row may have been rejected/deleted while we were writing; re-check once.
    if (!wanted(await loadTimeOff(timeOffId))) await deleteEvent(token, timeOffId);
  } else {
    await deleteEvent(token, timeOffId);
  }
}

async function syncOne(userId: string, timeOffId: string) {
  const link = await getLink(userId);
  if (!link) return;
  try {
    await reconcile(link, timeOffId);
    await setLinkStatus(userId, null);
  } catch (e) {
    await setLinkStatus(userId, (e as Error).message);
    throw e;
  }
}

/** On connect: put every approved upcoming day off on the calendar. */
async function backfill(link: Link) {
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await admin
    .from('time_offs').select('id, user_id, date, status, half_day')
    .eq('user_id', link.user_id).gte('date', today).or('status.is.null,status.eq.approved')
    .order('date').limit(200);
  const token = await accessToken(link);
  for (const t of (data ?? []) as TimeOffRow[]) await upsertEvent(token, t, link.timezone);
}

// ---------- routes ----------

async function handleCallback(url: URL): Promise<Response> {
  const state = await readState(url.searchParams.get('state') ?? '');
  const back = (r: string, status: string) => Response.redirect(`${allowedReturn(r)}/days-off?gcal=${status}`, 302);
  if (!state) return back(DEFAULT_APP, 'error');
  if (url.searchParams.get('error') || !url.searchParams.get('code')) return back(state.r, 'cancelled');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code')!, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
    }),
  });
  const tok = await res.json();
  if (!res.ok || !tok.refresh_token) {
    console.error('token exchange failed', tok.error ?? res.status, !!tok.refresh_token);
    return back(state.r, 'error');
  }
  if (!String(tok.scope ?? '').includes('calendar.events')) return back(state.r, 'noscope');

  let email: string | null = null;
  try {
    const p = JSON.parse(fromB64url(tok.id_token.split('.')[1]));
    email = p.email ?? null;
  } catch { /* email is cosmetic */ }

  const link: Link = { user_id: state.u, refresh_token: tok.refresh_token, timezone: state.tz, google_email: email };
  const { error } = await admin.from('google_calendar_links').upsert({
    ...link, connected_at: new Date().toISOString(), last_error: null,
  });
  if (error) {
    console.error('save link failed', error.message);
    return back(state.r, 'error');
  }
  tokenCache.set(state.u, { token: tok.access_token, exp: Date.now() + tok.expires_in * 1000 });

  try {
    await backfill(link);
    await setLinkStatus(state.u, null);
  } catch (e) {
    await setLinkStatus(state.u, (e as Error).message);
  }
  return back(state.r, 'connected');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);

  try {
    if (req.method === 'GET') return await handleCallback(url);
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const body = await req.json().catch(() => ({}));

    if (body.action === 'sync') {
      if (req.headers.get('x-gcal-secret') !== (await getInternalSecret())) return json({ error: 'Forbidden' }, 403);
      if (!body.time_off_id || !body.user_id) return json({ error: 'Missing ids' }, 400);
      await syncOne(body.user_id, body.time_off_id);
      return json({ ok: true });
    }

    const userId = await userFromRequest(req);
    if (!userId) return json({ error: 'Not signed in' }, 401);

    if (body.action === 'start') {
      if (!CLIENT_ID || !CLIENT_SECRET) return json({ error: 'Google Calendar sync is not configured yet.' }, 503);
      let tz = 'UTC';
      try { tz = new Intl.DateTimeFormat('en-US', { timeZone: body.timezone }).resolvedOptions().timeZone; } catch { /* keep UTC */ }
      const state = await signState({ u: userId, r: allowedReturn(body.returnTo), tz, exp: Date.now() + 10 * 60_000 });
      const params = new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPES,
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
      });
      return json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
    }

    if (body.action === 'status') {
      const { data } = await admin.from('google_calendar_links').select('google_email, last_error, connected_at').eq('user_id', userId).maybeSingle();
      return json({ connected: !!data, email: data?.google_email ?? null, lastError: data?.last_error ?? null });
    }

    if (body.action === 'disconnect') {
      const link = await getLink(userId);
      if (link) {
        await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(link.refresh_token)}`, { method: 'POST' }).catch(() => {});
        await admin.from('google_calendar_links').delete().eq('user_id', userId);
        tokenCache.delete(userId);
      }
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }
});
