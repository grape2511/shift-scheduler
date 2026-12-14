import { supabase } from './supabase';
import type { User, Shift, TimeOff, TimeOffCategory, TimeOffStatus, Notification, SwapRequest, ClockRecord, ClockCorrection, CoverageNote, ShiftTask, PartialCoverage } from '../types';

// PostgREST caps a single .select() at 1000 rows (db.max_rows). Once a table
// crosses that, a plain .select('*') silently drops rows — which is how agents
// ended up unable to clock out: their fresh clock-in wasn't in the truncated
// batch the browser downloaded, so the UI still showed "Clock In". This pages
// through in 1000-row chunks and returns every row.
const PAGE = 1000;
// Paging across the 1000-row cap REQUIRES a stable total order. Without an
// explicit ORDER BY, PostgREST's successive .range() requests can return rows in
// a different order each time, so the page boundary skips some rows and repeats
// others — once a table passes 1000 rows a session silently loses data (e.g. an
// agent who couldn't see any of their assigned shifts). Order by a unique key
// (the primary key) so every row is fetched exactly once. Tables without an `id`
// column pass their composite PK columns.
async function fetchAllRows(table: string, orderBy: string[] = ['id']): Promise<any[]> {
  const all: any[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = supabase.from(table).select('*');
    for (const col of orderBy) query = query.order(col, { ascending: true });
    const { data, error } = await query.range(from, from + PAGE - 1);
    if (error) { console.error(`fetchAllRows(${table})`, error); break; }
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE) break;
  }
  return all;
}

// ---- Profiles ----

export async function fetchAllProfiles(): Promise<User[]> {
  const { data, error } = await supabase.from('profiles').select('*');
  if (error) { console.error('fetchAllProfiles', error); return []; }
  return (data || []).map(p => ({
    id: p.id,
    name: p.name,
    email: p.email || '',
    role: p.role as User['role'],
    color: p.color,
    country: p.country || undefined,
    timezone: p.timezone || undefined,
    enabledHolidayCountries: p.enabled_holiday_countries || undefined,
    ptoAllowance: p.pto_allowance ?? 21,
    sickDaysAllowance: p.sick_days_allowance ?? 7,
    startDate: p.start_date || undefined,
    holidaysDeductPto: p.holidays_deduct_pto ?? true,
    label: p.label || undefined,
    labels: p.labels || undefined,
    slackWebhookUrl: p.slack_webhook_url || undefined,
    slackMissedClockInWebhookUrl: p.slack_missed_clockin_webhook_url || undefined,
    slackNotifications: p.slack_notifications || undefined,
    active: p.active ?? true,
    canEditOwnHours: p.can_edit_own_hours ?? false,
    flexibleHours: p.flexible_hours ?? false,
  }));
}

export async function updateProfile(id: string, updates: Partial<User> & { enabled_holiday_countries?: string[] }) {
  // Map camelCase to snake_case for Supabase
  const dbUpdates: Record<string, unknown> = {};
  if (updates.name !== undefined) dbUpdates.name = updates.name;
  if (updates.email !== undefined) dbUpdates.email = updates.email;
  if (updates.role !== undefined) dbUpdates.role = updates.role;
  if (updates.color !== undefined) dbUpdates.color = updates.color;
  if (updates.country !== undefined) dbUpdates.country = updates.country;
  if (updates.timezone !== undefined) dbUpdates.timezone = updates.timezone;
  if (updates.enabledHolidayCountries !== undefined) dbUpdates.enabled_holiday_countries = updates.enabledHolidayCountries;
  if (updates.enabled_holiday_countries !== undefined) dbUpdates.enabled_holiday_countries = updates.enabled_holiday_countries;
  if (updates.ptoAllowance !== undefined) dbUpdates.pto_allowance = updates.ptoAllowance;
  if (updates.sickDaysAllowance !== undefined) dbUpdates.sick_days_allowance = updates.sickDaysAllowance;
  if (updates.holidaysDeductPto !== undefined) dbUpdates.holidays_deduct_pto = updates.holidaysDeductPto;
  if (updates.startDate !== undefined) dbUpdates.start_date = updates.startDate || null; // '' clears it
  if (updates.label !== undefined) dbUpdates.label = updates.label || null;
  if (updates.labels !== undefined) dbUpdates.labels = updates.labels || [];
  if (updates.slackWebhookUrl !== undefined) dbUpdates.slack_webhook_url = updates.slackWebhookUrl;
  if (updates.slackMissedClockInWebhookUrl !== undefined) dbUpdates.slack_missed_clockin_webhook_url = updates.slackMissedClockInWebhookUrl || null;
  if ((updates as any).slackNotifications !== undefined) dbUpdates.slack_notifications = (updates as any).slackNotifications;
  if (updates.active !== undefined) dbUpdates.active = updates.active;
  if (updates.flexibleHours !== undefined) dbUpdates.flexible_hours = updates.flexibleHours;
  const { error } = await supabase.from('profiles').update(dbUpdates).eq('id', id);
  if (error) console.error('updateProfile', error);
}

// Admin-only: changes an agent's email everywhere it lives — profile, login
// account (auth.users) and sign-in identities — in one transaction. Returns an
// error message on failure (e.g. invalid or already-used address).
export async function adminUpdateEmail(userId: string, email: string): Promise<string | null> {
  const { error } = await supabase.rpc('admin_update_agent_email', { p_user_id: userId, p_email: email });
  if (error) {
    console.error('adminUpdateEmail', error);
    return error.message;
  }
  return null;
}

// ---- Flexible hours (no fixed schedule) ----
// Each clock-in creates its own "Compliance Team" shift row + clock record server-side,
// atomically; a DB trigger keeps that shift's start/end equal to the clock times.

export async function flexClockIn(): Promise<string | null> {
  const { error } = await supabase.rpc('flex_clock_in');
  if (error) { console.error('flexClockIn', error); return error.message; }
  return null;
}

export async function flexClockOut(shiftId: string): Promise<string | null> {
  const { error } = await supabase.rpc('flex_clock_out', { p_shift_id: shiftId });
  if (error) { console.error('flexClockOut', error); return error.message; }
  return null;
}

// ---- Invites (admin only; RLS) ----

export interface Invite {
  id: string;
  email: string;
  name: string;
  country?: string;
  labels: string[];
  flexibleHours: boolean;
  createdAt: string;
  acceptedAt?: string;
}

export async function fetchInvites(): Promise<Invite[]> {
  const { data, error } = await supabase.from('invites').select('*').order('created_at', { ascending: false });
  if (error) { console.error('fetchInvites', error); return []; }
  return (data || []).map(r => ({
    id: r.id,
    email: r.email,
    name: r.name,
    country: r.country || undefined,
    labels: r.labels || [],
    flexibleHours: r.flexible_hours,
    createdAt: r.created_at,
    acceptedAt: r.accepted_at || undefined,
  }));
}

export async function createInvite(invite: { email: string; name: string; country?: string; labels: string[]; flexibleHours: boolean; invitedBy: string }): Promise<string | null> {
  const { error } = await supabase.from('invites').insert({
    email: invite.email.trim().toLowerCase(),
    name: invite.name.trim(),
    country: invite.country || null,
    labels: invite.labels,
    flexible_hours: invite.flexibleHours,
    invited_by: invite.invitedBy,
  });
  if (error) {
    console.error('createInvite', error);
    return error.code === '23505' ? 'This email has already been invited.' : error.message;
  }
  return null;
}

export async function deleteInvite(id: string) {
  const { error } = await supabase.from('invites').delete().eq('id', id);
  if (error) console.error('deleteInvite', error);
}

export async function deleteProfile(id: string) {
  // Delete from auth (cascades to profiles via trigger)
  // For now just delete the profile row — auth admin delete requires service role
  const { error } = await supabase.from('profiles').delete().eq('id', id);
  if (error) console.error('deleteProfile', error);
}

// ---- Shifts ----

export async function fetchAllShifts(): Promise<Shift[]> {
  const data = await fetchAllRows('shifts');
  return data.map(s => ({
    id: s.id,
    name: s.name,
    date: s.date,
    startTime: s.start_time,
    endTime: s.end_time,
    timezone: s.timezone,
    assignedAgentIds: [...new Set(s.assigned_agent_ids || [])] as string[],
    recurring: s.recurring as Shift['recurring'],
    recurringGroupId: s.recurring_group_id || undefined,
    requiredAgents: s.required_agents,
    color: s.color,
    notes: s.notes || undefined,
  }));
}

export async function insertShifts(shifts: Shift[]) {
  const rows = shifts.map(s => ({
    id: s.id,
    name: s.name,
    date: s.date,
    start_time: s.startTime,
    end_time: s.endTime,
    timezone: s.timezone,
    assigned_agent_ids: [...new Set(s.assignedAgentIds)],
    recurring: s.recurring,
    recurring_group_id: s.recurringGroupId || null,
    required_agents: s.requiredAgents,
    color: s.color,
    notes: s.notes || null,
  }));
  // Batch in chunks of 20 to avoid Supabase payload limits
  for (let i = 0; i < rows.length; i += 20) {
    const batch = rows.slice(i, i + 20);
    const { error } = await supabase.from('shifts').insert(batch);
    if (error) console.error('insertShifts batch', i, error);
  }
}

export async function updateShift(shift: Shift) {
  const { error } = await supabase.from('shifts').update({
    name: shift.name,
    date: shift.date,
    start_time: shift.startTime,
    end_time: shift.endTime,
    timezone: shift.timezone,
    assigned_agent_ids: [...new Set(shift.assignedAgentIds)],
    recurring: shift.recurring,
    recurring_group_id: shift.recurringGroupId || null,
    required_agents: shift.requiredAgents,
    color: shift.color,
    notes: shift.notes || null,
  }).eq('id', shift.id);
  if (error) console.error('updateShift', error);
}

export async function deleteShift(id: string) {
  const { error } = await supabase.from('shifts').delete().eq('id', id);
  if (error) console.error('deleteShift', error);
}

export async function deleteShifts(ids: string[]) {
  const { error } = await supabase.from('shifts').delete().in('id', ids);
  if (error) console.error('deleteShifts', error);
}

export async function updateShiftAssignment(shiftId: string, agentIds: string[]) {
  const { error } = await supabase.from('shifts').update({ assigned_agent_ids: [...new Set(agentIds)] }).eq('id', shiftId);
  if (error) console.error('updateShiftAssignment', error);
}

// ---- Time Offs ----

export async function fetchAllTimeOffs(): Promise<TimeOff[]> {
  const data = await fetchAllRows('time_offs');
  return data.map(t => ({
    id: t.id,
    userId: t.user_id,
    date: t.date,
    reason: t.reason || undefined,
    category: t.category || undefined,
    status: t.status || 'approved',
    halfDay: t.half_day || false,
    createdAt: t.created_at || undefined,
  }));
}

// Distinguishes a duplicate day (unique index on user_id+date, code 23505) from
// real failures (RLS, network, …) so the UI doesn't report every error as a duplicate.
export type InsertTimeOffResult = { ok: true } | { ok: false; duplicate: boolean; message: string };

export async function insertTimeOff(timeOff: TimeOff): Promise<InsertTimeOffResult> {
  const { error } = await supabase.from('time_offs').insert({
    id: timeOff.id,
    user_id: timeOff.userId,
    date: timeOff.date,
    reason: timeOff.reason || null,
    category: timeOff.category || null,
    status: timeOff.status || 'approved',
    half_day: timeOff.halfDay || false,
    created_at: timeOff.createdAt || new Date().toISOString(),
  });
  if (!error) return { ok: true };
  console.error('insertTimeOff', error);
  return { ok: false, duplicate: error.code === '23505', message: error.message };
}

export async function deleteTimeOff(id: string) {
  const { error } = await supabase.from('time_offs').delete().eq('id', id);
  if (error) console.error('deleteTimeOff', error);
}

export async function updateTimeOffStatus(id: string, status: string) {
  const { error } = await supabase.from('time_offs').update({ status }).eq('id', id);
  if (error) console.error('updateTimeOffStatus', error);
}

// Edit an already-submitted request (half/full day, category, note). Agents may
// edit their own rows and admins any row — both covered by existing RLS policies.
export async function updateTimeOff(
  id: string,
  updates: { category?: TimeOffCategory; halfDay?: boolean; reason?: string; status?: TimeOffStatus },
): Promise<boolean> {
  const payload: Record<string, unknown> = {};
  if (updates.category !== undefined) payload.category = updates.category;
  if (updates.halfDay !== undefined) payload.half_day = updates.halfDay;
  if (updates.reason !== undefined) payload.reason = updates.reason || null;
  if (updates.status !== undefined) payload.status = updates.status;
  const { error } = await supabase.from('time_offs').update(payload).eq('id', id);
  if (error) console.error('updateTimeOff', error);
  return !error;
}

// ---- Notifications ----

export async function fetchNotifications(userId: string): Promise<Notification[]> {
  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) { console.error('fetchNotifications', error); return []; }
  return (data || []).map(n => ({
    id: n.id,
    userId: n.user_id,
    message: n.message,
    timestamp: n.created_at,
    read: n.read,
    type: n.type as Notification['type'],
    swapRequestId: n.swap_request_id || undefined,
  }));
}

export async function insertNotification(notif: Notification) {
  const { error } = await supabase.from('notifications').insert({
    id: notif.id,
    user_id: notif.userId,
    message: notif.message,
    type: notif.type,
    read: notif.read,
    swap_request_id: notif.swapRequestId || null,
    created_at: notif.timestamp,
  });
  if (error) console.error('insertNotification', error);
}

export async function markNotificationRead(id: string) {
  const { error } = await supabase.from('notifications').update({ read: true }).eq('id', id);
  if (error) console.error('markNotificationRead', error);
}

export async function markAllNotificationsRead(userId: string) {
  const { error } = await supabase.from('notifications').update({ read: true }).eq('user_id', userId).eq('read', false);
  if (error) console.error('markAllNotificationsRead', error);
}

// ---- Swap Requests ----

export async function fetchAllSwapRequests(): Promise<SwapRequest[]> {
  const data = await fetchAllRows('swap_requests');
  return data.map(r => ({
    id: r.id,
    fromShiftId: r.from_shift_id,
    toShiftId: r.to_shift_id,
    fromAgentId: r.from_agent_id,
    toAgentId: r.to_agent_id,
    reason: r.reason || undefined,
    status: r.status as SwapRequest['status'],
    timestamp: r.created_at,
  }));
}

export async function insertSwapRequest(req: SwapRequest) {
  const { error } = await supabase.from('swap_requests').insert({
    id: req.id,
    from_shift_id: req.fromShiftId,
    to_shift_id: req.toShiftId,
    from_agent_id: req.fromAgentId,
    to_agent_id: req.toAgentId,
    reason: req.reason || null,
    status: req.status,
    created_at: req.timestamp,
  });
  if (error) console.error('insertSwapRequest', error);
}

export async function updateSwapRequestStatus(id: string, status: 'accepted' | 'declined') {
  const { error } = await supabase.from('swap_requests').update({ status }).eq('id', id);
  if (error) console.error('updateSwapRequestStatus', error);
}

// ---- Coverage Notes ----

export async function fetchAllCoverageNotes(): Promise<CoverageNote[]> {
  const data = await fetchAllRows('coverage_notes', ['user_id', 'week_start']);
  return data.map(n => ({
    userId: n.user_id,
    weekStart: n.week_start,
    note: n.note,
  }));
}

export async function upsertCoverageNote(userId: string, weekStart: string, note: string, updatedBy?: string) {
  const { error } = await supabase.from('coverage_notes').upsert({
    user_id: userId,
    week_start: weekStart,
    note,
    updated_by: updatedBy || null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,week_start' });
  if (error) console.error('upsertCoverageNote', error);
}

export async function deleteCoverageNote(userId: string, weekStart: string) {
  const { error } = await supabase.from('coverage_notes').delete().eq('user_id', userId).eq('week_start', weekStart);
  if (error) console.error('deleteCoverageNote', error);
}

// ---- Shift Tasks (authoritative task assignments, maintained by a DB trigger) ----

export async function fetchAllShiftTasks(): Promise<ShiftTask[]> {
  const data = await fetchAllRows('shift_tasks', ['shift_id', 'user_id']);
  return data.map(t => ({
    shiftId: t.shift_id,
    userId: t.user_id,
    task: t.task,
  }));
}

// ---- Shift Partials (per-agent partial-coverage windows) ----

export async function fetchAllShiftPartials(): Promise<PartialCoverage[]> {
  const data = await fetchAllRows('shift_partials', ['shift_id', 'user_id']);
  return data.map(p => ({
    shiftId: p.shift_id,
    userId: p.user_id,
    startTime: p.start_time,
    endTime: p.end_time,
  }));
}

export async function upsertShiftPartial(shiftId: string, userId: string, startTime: string, endTime: string) {
  const { error } = await supabase.from('shift_partials').upsert({
    shift_id: shiftId,
    user_id: userId,
    start_time: startTime,
    end_time: endTime,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'shift_id,user_id' });
  if (error) console.error('upsertShiftPartial', error);
}

export async function deleteShiftPartial(shiftId: string, userId: string) {
  const { error } = await supabase.from('shift_partials').delete().eq('shift_id', shiftId).eq('user_id', userId);
  if (error) console.error('deleteShiftPartial', error);
}

// ---- Clock Records ----

export async function fetchAllClockRecords(): Promise<ClockRecord[]> {
  const data = await fetchAllRows('clock_records');
  return data.map(r => ({
    id: r.id,
    shiftId: r.shift_id,
    userId: r.user_id,
    clockIn: r.clock_in,
    clockOut: r.clock_out,
  }));
}

export async function upsertClockRecord(record: ClockRecord) {
  const { error } = await supabase.from('clock_records').upsert({
    id: record.id,
    shift_id: record.shiftId,
    user_id: record.userId,
    clock_in: record.clockIn,
    clock_out: record.clockOut,
  }, { onConflict: 'shift_id,user_id' });
  if (error) console.error('upsertClockRecord', error);
}

// ---- Clock Corrections (agent-submitted, admin-approved) ----

export async function fetchAllClockCorrections(): Promise<ClockCorrection[]> {
  const data = await fetchAllRows('clock_corrections');
  return data.map(c => ({
    id: c.id,
    shiftId: c.shift_id,
    userId: c.user_id,
    proposedClockIn: c.proposed_clock_in,
    proposedClockOut: c.proposed_clock_out,
    note: c.note || undefined,
    status: c.status as ClockCorrection['status'],
    createdAt: c.created_at,
    reviewedBy: c.reviewed_by || undefined,
    reviewedAt: c.reviewed_at || undefined,
  }));
}

export async function insertClockCorrection(c: ClockCorrection) {
  const { error } = await supabase.from('clock_corrections').insert({
    id: c.id,
    shift_id: c.shiftId,
    user_id: c.userId,
    proposed_clock_in: c.proposedClockIn,
    proposed_clock_out: c.proposedClockOut,
    note: c.note || null,
    status: c.status,
    created_at: c.createdAt,
  });
  if (error) console.error('insertClockCorrection', error);
}

export async function updateClockCorrectionStatus(
  id: string,
  status: 'approved' | 'rejected',
  reviewedBy: string,
) {
  const { error } = await supabase.from('clock_corrections').update({
    status,
    reviewed_by: reviewedBy,
    reviewed_at: new Date().toISOString(),
  }).eq('id', id);
  if (error) console.error('updateClockCorrectionStatus', error);
}
