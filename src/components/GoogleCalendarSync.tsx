import { useEffect, useState } from 'react';
import { CalendarCheck, CalendarPlus, AlertTriangle, Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';

// Lets the signed-in agent connect their Google Calendar so approved days off
// show up there as "Out of office" events. The sync itself runs server-side
// (time_offs trigger -> `gcal` edge function); this card only connects,
// shows status, and disconnects.

type Status = { connected: boolean; email: string | null; lastError: string | null };

const RESULT_MESSAGES: Record<string, { text: string; ok: boolean }> = {
  connected: { text: 'Google Calendar connected. Your approved days off are being added as Out of office events.', ok: true },
  cancelled: { text: 'Google Calendar connection was cancelled.', ok: false },
  noscope: { text: 'Calendar access wasn’t granted. Connect again and allow access to your calendar events.', ok: false },
  error: { text: 'Couldn’t connect Google Calendar. Please try again.', ok: false },
};

async function call(action: string, extra: Record<string, unknown> = {}) {
  const { data, error } = await supabase.functions.invoke('gcal', { body: { action, ...extra } });
  if (error) {
    let message = error.message;
    try { message = (await (error as { context?: Response }).context?.json())?.error || message; } catch { /* keep default */ }
    throw new Error(message);
  }
  return data;
}

export function GoogleCalendarSync() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    // Coming back from Google: show the result once, then clean the URL.
    const params = new URLSearchParams(window.location.search);
    const result = params.get('gcal');
    if (result) {
      setNotice(RESULT_MESSAGES[result] || RESULT_MESSAGES.error);
      params.delete('gcal');
      const qs = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
    }
    call('status').then(setStatus).catch(() => setStatus(null));
  }, []);

  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await call('start', {
        returnTo: window.location.origin,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      window.location.href = url;
    } catch (e) {
      setNotice({ text: (e as Error).message, ok: false });
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!confirm('Stop syncing days off to your Google Calendar? Events already created stay on your calendar.')) return;
    setBusy(true);
    try {
      await call('disconnect');
      setStatus({ connected: false, email: null, lastError: null });
      setNotice(null);
    } catch (e) {
      setNotice({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  // Hide entirely if the status call failed (e.g. function not deployed yet).
  if (!status && !notice) return null;

  const connected = !!status?.connected;

  return (
    <div className="mb-4 rounded-lg border border-gray-200 bg-white p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {connected
            ? <CalendarCheck className="w-4 h-4 text-green-600 shrink-0" />
            : <CalendarPlus className="w-4 h-4 text-gray-400 shrink-0" />}
          <div className="min-w-0">
            <p className="text-sm font-medium text-gray-900">Google Calendar</p>
            <p className="text-xs text-gray-500 truncate">
              {connected
                ? `Approved days off appear as Out of office${status?.email ? ` on ${status.email}` : ''}`
                : 'Add your approved days off to your work calendar as Out of office events'}
            </p>
          </div>
        </div>
        {status && (
          <button
            onClick={connected ? disconnect : connect}
            disabled={busy}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors shrink-0 disabled:opacity-50 ${
              connected
                ? 'text-gray-600 bg-gray-100 hover:bg-gray-200'
                : 'text-white bg-indigo-600 hover:bg-indigo-700'
            }`}
          >
            {busy && <Loader2 className="w-3 h-3 animate-spin" />}
            {connected ? 'Disconnect' : 'Connect'}
          </button>
        )}
      </div>
      {connected && status?.lastError && (
        <div className="mt-2 flex items-start gap-1.5 text-xs text-amber-700">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>
            Last sync failed: {status.lastError}{' '}
            <button onClick={connect} className="underline">Reconnect</button>
          </span>
        </div>
      )}
      {notice && (
        <p className={`mt-2 text-xs ${notice.ok ? 'text-green-700' : 'text-red-600'}`}>{notice.text}</p>
      )}
    </div>
  );
}
