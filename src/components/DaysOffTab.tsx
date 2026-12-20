import { useState, useRef } from 'react';
import { useApp } from '../store/AppContext';
import { v4 as uuid } from 'uuid';
import { Calendar, X, ChevronLeft, ChevronRight, Plus, Check, Pencil, Trash2 } from 'lucide-react';
import { updateTimeOffStatus, updateTimeOff } from '../lib/database';
import { format, parseISO, addMonths, addDays, isSameMonth, isToday } from 'date-fns';
import { getMonthCalendarDays, formatDate, formatDayNum, formatMonthYear } from '../utils/dates';
import { getHolidays, getCountryName } from '../utils/holidays';
import { TIME_OFF_CATEGORIES, type TimeOffCategory, type TimeOff } from '../types';
import { insertTimeOff, deleteTimeOff as dbDeleteTimeOff, insertNotification, updateShiftAssignment } from '../lib/database';
import { sendSlackNotification } from '../utils/slack';
import { ScheduleView } from './ScheduleView';
import { financeGapShifts } from '../utils/leaveGuard';
import { GoogleCalendarSync } from './GoogleCalendarSync';
import { activeDayOffs, dayOffUsed, dayOffFits, approvedDayOffAmount, fullDayOnceApproved } from '../utils/dayOff';

export function DaysOffTab() {
  const { state, dispatch, getPtoBalance } = useApp();
  const [showForm, setShowForm] = useState(false);
  const [timeOffDate, setTimeOffDate] = useState('');
  const [timeOffEndDate, setTimeOffEndDate] = useState('');
  const [timeOffMode, setTimeOffMode] = useState<'single' | 'period'>('single');
  const [timeOffReason, setTimeOffReason] = useState('');
  const [timeOffCategory, setTimeOffCategory] = useState<TimeOffCategory>('vacation');
  const [timeOffHalfDay, setTimeOffHalfDay] = useState(false);
  const [calendarDate, setCalendarDate] = useState(new Date());
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Synchronous guard: `isSubmitting` is React state, so a rapid double-click
  // fires both handlers before the re-render flips it — both see `false` and both
  // send a Slack alert. A ref updates immediately and blocks the second call.
  const submittingRef = useRef(false);

  // Editing an already-submitted request (pending or approved)
  const [editing, setEditing] = useState<TimeOff | null>(null);
  const [editHalfDay, setEditHalfDay] = useState(false);
  const [editCategory, setEditCategory] = useState<TimeOffCategory>('vacation');
  const [editReason, setEditReason] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  // Clicking a pending request jumps the calendar on the right to that day.
  // `focusToken` bumps on every click so re-clicking the same date re-jumps.
  const [focusDate, setFocusDate] = useState<string | undefined>();
  const [focusToken, setFocusToken] = useState(0);
  const jumpToDate = (d: string) => { setFocusDate(d); setFocusToken(t => t + 1); };

  const now = new Date();
  const myTimeOffs = state.timeOffs.filter(t => t.userId === state.currentUser.id);
  const balance = getPtoBalance(state.currentUser.id);
  const calDays = getMonthCalendarDays(calendarDate);
  const myShifts = state.shifts.filter(s => s.assignedAgentIds.includes(state.currentUser.id));

  const getCategoryInfo = (cat?: string) => TIME_OFF_CATEGORIES.find(c => c.value === cat) || TIME_OFF_CATEGORIES[0];

  const getDatesInRange = (start: string, end: string): string[] => {
    const dates: string[] = [];
    let current = parseISO(start);
    const endDate = parseISO(end);
    while (current <= endDate) {
      dates.push(format(current, 'yyyy-MM-dd'));
      current = addDays(current, 1);
    }
    return dates;
  };

  // Check if requesting time off on selected date(s) would cause coverage issues
  const coverageWarnings = (() => {
    if (!timeOffDate || state.currentUser.role === 'admin') return [];
    const dates = timeOffMode === 'period' && timeOffEndDate ? getDatesInRange(timeOffDate, timeOffEndDate).filter(d => {
      const day = new Date(d + 'T12:00:00').getDay();
      return day !== 0 && day !== 6;
    }) : [timeOffDate];
    const warnings: { date: string; shiftName: string; afterCount: number; required: number; teammates: string[] }[] = [];
    dates.forEach(date => {
      const shiftsOnDay = state.shifts.filter(s => s.date === date && s.assignedAgentIds.includes(state.currentUser.id));
      shiftsOnDay.forEach(s => {
        const afterCount = s.assignedAgentIds.filter(id => id !== state.currentUser.id).length;
        if (afterCount < s.requiredAgents) {
          const teammates = s.assignedAgentIds
            .filter(id => id !== state.currentUser.id)
            .map(id => state.users.find(u => u.id === id)?.name || 'Unknown');
          warnings.push({ date, shiftName: s.name, afterCount, required: s.requiredAgents, teammates });
        }
      });
    });
    return warnings;
  })();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;
    if (!timeOffDate) return;
    if (timeOffMode === 'period' && !timeOffEndDate) return;
    if (timeOffMode === 'period' && timeOffEndDate < timeOffDate) {
      alert('End date must be after start date.');
      return;
    }

    // Check for duplicate requests on the same date(s). A previously rejected
    // request must NOT block a resubmission — circumstances may have changed and
    // the agent is allowed to ask again. Only pending/approved records count.
    const checkDates = timeOffMode === 'period' && timeOffEndDate ? getDatesInRange(timeOffDate, timeOffEndDate) : [timeOffDate];
    // A day holds one full-day request or two half-day ones (e.g. ½ vacation + ½ sick).
    const duplicates = checkDates.filter(d => !dayOffFits(myTimeOffs, state.currentUser.id, d, timeOffHalfDay));
    if (duplicates.length > 0) {
      const halfLeft = duplicates.filter(d => dayOffUsed(myTimeOffs, state.currentUser.id, d) === 0.5);
      alert(
        `You already have a day off request for: ${duplicates.join(', ')}` +
        (halfLeft.length > 0 && !timeOffHalfDay
          ? `\n\n${halfLeft.join(', ')} already has a half day — tick "Half day" to request the other half.`
          : '\n\nTo change it, edit or cancel the existing request in your lists below.')
      );
      return;
    }

    const allDates = timeOffMode === 'period' ? getDatesInRange(timeOffDate, timeOffEndDate) : [timeOffDate];
    // PTO is counted in business days — skip weekends
    const effectiveDates = timeOffMode === 'period' ? allDates.filter(d => {
      const day = new Date(d + 'T12:00:00').getDay();
      return day !== 0 && day !== 6;
    }) : allDates;
    const daysCount = effectiveDates.length;

    // A finance specialist can't take a full day off from a shift where they're
    // the only finance specialist (half days keep them on shift). Sick days are
    // exempt: being unwell isn't optional, so a finance specialist can always
    // report sick — the admin still sees the coverage gap at approval time and
    // arranges cover. The block only applies to discretionary time off.
    if (state.currentUser.role !== 'admin' && !timeOffHalfDay && timeOffCategory !== 'sick') {
      const gaps = effectiveDates.flatMap(d =>
        financeGapShifts(state.currentUser.id, d, state.shifts, state.users).map(s => `${s.name} on ${d}`)
      );
      if (gaps.length > 0) {
        alert(
          `You can't take this time off — you're the only finance specialist on:\n\n${gaps.join('\n')}\n\n` +
          `Swap with another finance specialist first, or ask an admin to arrange cover.`
        );
        return;
      }
    }

    if (timeOffCategory === 'sick' && balance.sickRemaining <= 0) {
      if (!confirm('You have no remaining sick days this year. Continue anyway?')) return;
    } else if (timeOffCategory !== 'sick' && balance.remaining <= 0) {
      if (!confirm('You have no remaining paid days off this year. Continue anyway?')) return;
    }
    const isAdmin = state.currentUser.role === 'admin';
    const status = (isAdmin ? 'approved' : 'pending') as 'approved' | 'pending';
    const submittedAt = new Date().toISOString();

    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      let anyInserted = false;
      const failures: string[] = [];
      for (const date of effectiveDates) {
        const record = {
          id: uuid(),
          userId: state.currentUser.id,
          date,
          reason: timeOffReason || undefined,
          category: timeOffCategory,
          status,
          halfDay: timeOffHalfDay,
          createdAt: submittedAt,
        };
        const result = await insertTimeOff(record);
        if (result.ok) {
          dispatch({ type: 'ADD_TIME_OFF', payload: record });
          anyInserted = true;
        } else if (!result.duplicate) {
          failures.push(`${date}: ${result.message}`);
        }
      }

      if (failures.length > 0) {
        alert(`Couldn't save your day off request for:\n${failures.join('\n')}\n\nPlease try again or contact an admin.`);
        if (!anyInserted) return;
      }

      // Every date was a duplicate (rejected by the DB) — don't notify.
      if (!anyInserted) {
        alert('You already have a day off request for the selected date(s).');
        return;
      }

      const dateLabel = daysCount > 1 ? `${timeOffDate} to ${timeOffEndDate} (${daysCount} working days)` : timeOffDate;
      const slackAdmin = state.users.find(u => u.role === 'admin' && u.slackWebhookUrl);
      const slackPrefs = slackAdmin?.slackNotifications || {};

      if (!isAdmin) {
        // New requests surface as the red badge on the Days Off tab — no bell
        // notification for the admin (Slack still fires below).
        if (slackAdmin?.slackWebhookUrl && (slackPrefs.slackNotifyTimeOff ?? true)) {
          sendSlackNotification(slackAdmin.slackWebhookUrl,
            `🏖️ *Time off request*: ${state.currentUser.name} is requesting *${timeOffHalfDay ? 'half day' : 'full day'}* (${timeOffCategory}) off on ${dateLabel}${timeOffReason ? ` — ${timeOffReason}` : ''}`
          );
        }
      } else {
        if (slackAdmin?.slackWebhookUrl && (slackPrefs.slackNotifyTimeOff ?? true)) {
          sendSlackNotification(slackAdmin.slackWebhookUrl,
            `📅 *Admin day off scheduled*: ${state.currentUser.name} will be off on ${dateLabel} — *${timeOffHalfDay ? 'half day' : 'full day'}* (${timeOffCategory})${timeOffReason ? ` — ${timeOffReason}` : ''}`
          );
        }
      }

      setTimeOffDate('');
      setTimeOffEndDate('');
      setTimeOffMode('single');
      setTimeOffReason('');
      setTimeOffCategory('vacation');
      setTimeOffHalfDay(false);
      setShowForm(false);
    } finally {
      setIsSubmitting(false);
      submittingRef.current = false;
    }
  };

  const handleRemove = (id: string) => {
    dispatch({ type: 'REMOVE_TIME_OFF', payload: id });
    dbDeleteTimeOff(id);
  };

  const openEdit = (to: TimeOff) => {
    setEditing(to);
    setEditHalfDay(!!to.halfDay);
    setEditCategory((to.category as TimeOffCategory) || 'vacation');
    setEditReason(to.reason || '');
  };

  // Save an edit to a request that was already submitted. A half↔full change on an
  // *approved* request also has to fix the roster, because approval only unassigns
  // the agent for full days — a half day leaves them on shift.
  const handleSaveEdit = async () => {
    if (!editing || editSaving) return;
    const to = editing;
    const wasHalf = !!to.halfDay;
    const status = to.status || 'approved';
    const changed = wasHalf !== editHalfDay || (to.category || 'vacation') !== editCategory || (to.reason || '') !== editReason;
    if (!changed) { setEditing(null); return; }
    if (wasHalf && !editHalfDay && activeDayOffs(state.timeOffs, to.userId, to.date, to.id).length > 0) {
      alert(`There's another half-day request on ${to.date}. Cancel that one first, then make this a full day.`);
      return;
    }

    setEditSaving(true);
    try {
      const ok = await updateTimeOff(to.id, { category: editCategory, halfDay: editHalfDay, reason: editReason });
      if (!ok) { alert('Could not save the change — please try again.'); return; }
      dispatch({ type: 'UPDATE_TIME_OFF', payload: { id: to.id, updates: { category: editCategory, halfDay: editHalfDay, reason: editReason || undefined } } });

      // Half → full on an approved request: take them off that day's shifts.
      let rosterNote = '';
      if (status === 'approved' && wasHalf && !editHalfDay) {
        const shiftsOnDay = state.shifts.filter(s => s.date === to.date && s.assignedAgentIds.includes(to.userId));
        shiftsOnDay.forEach(s => {
          const newAgentIds = s.assignedAgentIds.filter(aid => aid !== to.userId);
          dispatch({ type: 'UNASSIGN_AGENT', payload: { shiftId: s.id, agentId: to.userId } });
          updateShiftAssignment(s.id, newAgentIds);
        });
        if (shiftsOnDay.length > 0) rosterNote = ` — removed from ${shiftsOnDay.length} shift${shiftsOnDay.length > 1 ? 's' : ''}`;
      }
      // Full → half on an approved request: they're back on shift for half the day,
      // but we can't know which shift they were pulled from, so the admin re-adds them.
      if (status === 'approved' && !wasHalf && editHalfDay && approvedDayOffAmount(state.timeOffs, to.userId, to.date, to.id) === 0) {
        rosterNote = ' — admin may need to re-add them to that day\'s shift';
      }

      const isMine = to.userId === state.currentUser.id;
      const label = `${wasHalf ? 'half day' : 'full day'} → ${editHalfDay ? 'half day' : 'full day'} (${editCategory})`;

      // Tell the admin whenever an agent changes something already approved.
      const slackAdmin = state.users.find(u => u.role === 'admin' && u.slackWebhookUrl);
      const slackPrefs = slackAdmin?.slackNotifications || {};
      if (isMine && state.currentUser.role !== 'admin' && slackAdmin?.slackWebhookUrl && (slackPrefs.slackNotifyTimeOff ?? true)) {
        sendSlackNotification(slackAdmin.slackWebhookUrl,
          `✏️ *Time off updated*: ${state.currentUser.name} changed their ${status} day off on ${to.date} — ${label}${rosterNote}`
        );
      }
      // Admin edited someone else's request — let that agent know.
      if (!isMine) {
        const notif = {
          id: uuid(),
          userId: to.userId,
          message: `Your day off on ${to.date} was updated by ${state.currentUser.name}: ${label}`,
          timestamp: new Date().toISOString(),
          read: false,
          type: 'info' as const,
        };
        dispatch({ type: 'ADD_NOTIFICATION', payload: notif });
        insertNotification(notif);
      }

      setEditing(null);
    } finally {
      setEditSaving(false);
    }
  };

  const handleCalendarDayClick = (dateStr: string) => {
    // A rejected request shouldn't lock the day — allow re-requesting it.
    // A day with one half-day request still has room for the other half.
    const used = dayOffUsed(myTimeOffs, state.currentUser.id, dateStr);
    if (used < 1) {
      setTimeOffDate(dateStr);
      setTimeOffHalfDay(used === 0.5);
      setShowForm(true);
    }
  };

  // Separate time offs by status and time
  const approvedUpcoming = myTimeOffs
    .filter(t => (t.status || 'approved') === 'approved' && t.date >= format(now, 'yyyy-MM-dd'))
    .sort((a, b) => a.date.localeCompare(b.date));
  const pending = myTimeOffs
    .filter(t => (t.status || 'approved') === 'pending')
    .sort((a, b) => a.date.localeCompare(b.date));
  const past = myTimeOffs
    .filter(t => (t.status || 'approved') === 'approved' && t.date < format(now, 'yyyy-MM-dd'))
    .sort((a, b) => b.date.localeCompare(a.date));
  const rejected = myTimeOffs
    .filter(t => (t.status || 'approved') === 'rejected')
    .sort((a, b) => b.date.localeCompare(a.date));

  // Pending PTO requests for approval (admin only)
  const isApprover = state.currentUser.role === 'admin';
  // Sort oldest-submitted first so requests can be approved in the order they
  // came in (first-come-first-served). Fall back to the day-off date when a
  // submission time is missing (legacy rows created before created_at existed).
  const pendingApprovals = isApprover
    ? state.timeOffs
        .filter(t => (t.status || 'approved') === 'pending' && t.userId !== state.currentUser.id)
        .sort((a, b) => (a.createdAt || a.date).localeCompare(b.createdAt || b.date))
    : [];

  // Check if approving a time-off would drop any shift below minimum required.
  // Half-day off leaves the agent on shift, so it never causes a shortage.
  const getShortageInfo = (timeOff: typeof state.timeOffs[0]) => {
    if (!fullDayOnceApproved(state.timeOffs, timeOff)) return [];
    const shiftsOnDay = state.shifts.filter(s => s.date === timeOff.date && s.assignedAgentIds.includes(timeOff.userId));
    const shortages: { shiftName: string; afterCount: number; required: number; teammates: string[] }[] = [];
    shiftsOnDay.forEach(s => {
      const afterCount = s.assignedAgentIds.filter(id => id !== timeOff.userId).length;
      if (afterCount < s.requiredAgents) {
        const teammates = s.assignedAgentIds
          .filter(id => id !== timeOff.userId)
          .map(id => state.users.find(u => u.id === id)?.name || 'Unknown');
        shortages.push({ shiftName: s.name, afterCount, required: s.requiredAgents, teammates });
      }
    });
    return shortages;
  };

  const handleApprove = (id: string) => {
    const to = state.timeOffs.find(t => t.id === id);
    if (!to) return;

    // Finance coverage: warn if this leaves a shift with no finance specialist.
    // Half-day off leaves the agent on shift — unless the other half is already
    // approved, in which case approving this one takes the whole day off.
    const fullDay = fullDayOnceApproved(state.timeOffs, to);
    const finGaps = !fullDay ? [] : financeGapShifts(to.userId, to.date, state.shifts, state.users);
    if (finGaps.length > 0) {
      const agent = state.users.find(u => u.id === to.userId);
      if (!confirm(`⚠️ ${agent?.name} is the only finance specialist on ${finGaps.map(s => s.name).join(', ')} (${to.date}). Approving leaves no finance specialist on shift.\n\nApprove anyway?`)) return;
    }

    // Check for coverage shortage
    const shortages = getShortageInfo(to);
    if (shortages.length > 0) {
      const agent = state.users.find(u => u.id === to.userId);
      const details = shortages.map(s => `${s.shiftName}: would have ${s.afterCount}/${s.required} agents`).join('\n');
      const proceed = confirm(
        `⚠️ Approving this will leave shifts understaffed:\n\n${details}\n\nApprove anyway, or ask ${agent?.name} to find a replacement first?`
      );
      if (!proceed) {
        // Notify the agent to find a replacement
        const shiftNames = shortages.map(s => s.shiftName).join(', ');
        const notif = {
          id: uuid(),
          userId: to.userId,
          message: `Your day off request for ${to.date} needs a replacement — ${shiftNames} would be understaffed. Please ask a teammate to cover before it can be approved.`,
          timestamp: new Date().toISOString(),
          read: false,
          type: 'info' as const,
        };
        dispatch({ type: 'ADD_NOTIFICATION', payload: notif });
        insertNotification(notif);
        return;
      }
    }

    dispatch({ type: 'UPDATE_TIME_OFF_STATUS', payload: { id, status: 'approved' } });
    updateTimeOffStatus(id, 'approved');

    // Half-day time off leaves the agent on their shifts — only full days unassign.
    const shiftsOnDay = !fullDay
      ? []
      : state.shifts.filter(s => s.date === to.date && s.assignedAgentIds.includes(to.userId));
    shiftsOnDay.forEach(s => {
      const newAgentIds = s.assignedAgentIds.filter(aid => aid !== to.userId);
      dispatch({ type: 'UNASSIGN_AGENT', payload: { shiftId: s.id, agentId: to.userId } });
      updateShiftAssignment(s.id, newAgentIds);
    });

    const notif = { id: uuid(), userId: to.userId, message: `Your ${to.halfDay ? 'half day' : 'time'} off request for ${to.date} has been approved ✅`, timestamp: new Date().toISOString(), read: false, type: 'info' as const };
    dispatch({ type: 'ADD_NOTIFICATION', payload: notif });
    insertNotification(notif);
    const slackAdmin2 = state.users.find(u => u.role === 'admin' && u.slackWebhookUrl);
    const slackPrefs2 = slackAdmin2?.slackNotifications || {};
    if (slackAdmin2?.slackWebhookUrl && (slackPrefs2.slackNotifyTimeOffApproval ?? true)) {
      const agent = state.users.find(u => u.id === to.userId);
      const suffix = !fullDay
        ? ' (½ day — kept on shifts)'
        : shiftsOnDay.length > 0
          ? ` (removed from ${shiftsOnDay.length} shift${shiftsOnDay.length > 1 ? 's' : ''})`
          : '';
      sendSlackNotification(slackAdmin2.slackWebhookUrl, `✅ *Time off approved*: ${agent?.name} on ${to.date}${suffix}`);
    }
  };

  const handleReject = (id: string) => {
    dispatch({ type: 'UPDATE_TIME_OFF_STATUS', payload: { id, status: 'rejected' } });
    updateTimeOffStatus(id, 'rejected');
    const to = state.timeOffs.find(t => t.id === id);
    if (to) {
      const notif = { id: uuid(), userId: to.userId, message: `Your time off request for ${to.date} has been declined ❌`, timestamp: new Date().toISOString(), read: false, type: 'info' as const };
      dispatch({ type: 'ADD_NOTIFICATION', payload: notif });
      insertNotification(notif);
      const slackAdmin3 = state.users.find(u => u.role === 'admin' && u.slackWebhookUrl);
      const slackPrefs3 = slackAdmin3?.slackNotifications || {};
      if (slackAdmin3?.slackWebhookUrl && (slackPrefs3.slackNotifyTimeOffApproval ?? true)) {
        const agent = state.users.find(u => u.id === to.userId);
        sendSlackNotification(slackAdmin3.slackWebhookUrl, `❌ *Time off rejected*: ${agent?.name} on ${to.date}`);
      }
    }
  };

  // Admin: cancel/delete another agent's request (pending or approved) so they can
  // re-request the date differently — e.g. swap a full sick day for two halves.
  // Deleting an approved full day does NOT put the agent back on their shifts.
  const handleAdminDelete = (to: TimeOff) => {
    const agent = state.users.find(u => u.id === to.userId);
    const status = to.status || 'approved';
    const label = `${to.halfDay ? '½ ' : ''}${TIME_OFF_CATEGORIES.find(c => c.value === to.category)?.label || 'day off'}`;
    const rosterNote = status === 'approved' && !to.halfDay
      ? '\n\nThey will NOT be re-added to their shifts automatically.'
      : '';
    if (!confirm(`Delete ${agent?.name || 'this agent'}'s ${status} ${label} on ${to.date}?${rosterNote}`)) return;

    dispatch({ type: 'REMOVE_TIME_OFF', payload: to.id });
    dbDeleteTimeOff(to.id);

    const notif = { id: uuid(), userId: to.userId, message: `Your ${label} request for ${to.date} was removed by an admin. You can submit a new request for that date.`, timestamp: new Date().toISOString(), read: false, type: 'info' as const };
    dispatch({ type: 'ADD_NOTIFICATION', payload: notif });
    insertNotification(notif);
  };

  // Team days off (approved + pending, upcoming)
  const teamDaysOff = state.timeOffs
    .filter(t => t.userId !== state.currentUser.id && ['approved', 'pending'].includes(t.status || 'approved') && t.date >= format(now, 'yyyy-MM-dd'))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, isApprover ? undefined : 20);

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Days Off</h2>
          <p className="text-sm text-gray-500">Manage your time off and see team availability</p>
        </div>
        <button
          onClick={() => setShowForm(true)}
          className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 transition-colors"
        >
          <Calendar className="w-4 h-4" />
          Request Time Off
        </button>
      </div>

      <GoogleCalendarSync />

      {/* PTO Policy Link */}
      <div className="mb-4 flex items-center gap-2 text-xs text-indigo-600">
        <a href="https://www.notion.so/PTO-Sick-Days-and-Holiday-Policy-27ec329efb4180258b20f57502902041" target="_blank" rel="noopener noreferrer" className="hover:underline">
          📋 Read our PTO, Sick Days &amp; Holiday Policy
        </a>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-6">
        <div className="bg-blue-50 rounded-lg p-3 text-center">
          <p className={`text-2xl font-bold ${balance.remaining <= 3 ? 'text-red-600' : 'text-blue-700'}`}>{balance.remaining}</p>
          <p className="text-[9px] text-blue-500 font-medium uppercase">PTO remaining</p>
        </div>
        <div className="bg-red-50 rounded-lg p-3 text-center">
          <p className={`text-2xl font-bold ${balance.sickRemaining <= 1 ? 'text-red-600' : 'text-red-500'}`}>{balance.sickRemaining}</p>
          <p className="text-[9px] text-red-400 font-medium uppercase">Sick remaining</p>
        </div>
        <div className="bg-amber-50 rounded-lg p-3 text-center">
          <p className="text-2xl font-bold text-amber-700">{balance.used}</p>
          <p className="text-[9px] text-amber-500 font-medium uppercase">PTO used</p>
        </div>
        <div className="bg-indigo-50 rounded-lg p-3 text-center">
          <p className="text-2xl font-bold text-indigo-700">{balance.sickUsed}</p>
          <p className="text-[9px] text-indigo-500 font-medium uppercase">Sick used</p>
        </div>
      </div>

      {/* Request Form */}
      {showForm && (
        <form onSubmit={handleSubmit} className="mb-6 bg-amber-50 rounded-xl border border-amber-200 p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-medium text-amber-800">Request Day Off</h3>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 bg-amber-100 rounded-lg p-0.5">
                <button type="button" onClick={() => { setTimeOffMode('single'); setTimeOffEndDate(''); }} className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${timeOffMode === 'single' ? 'bg-white text-amber-800 shadow-sm' : 'text-amber-600'}`}>Single Day</button>
                <button type="button" onClick={() => { setTimeOffMode('period'); setTimeOffHalfDay(false); }} className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${timeOffMode === 'period' ? 'bg-white text-amber-800 shadow-sm' : 'text-amber-600'}`}>Period</button>
              </div>
              {timeOffMode === 'single' && (
                <div className="flex items-center gap-1 bg-amber-100 rounded-lg p-0.5">
                  <button type="button" onClick={() => setTimeOffHalfDay(false)} className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${!timeOffHalfDay ? 'bg-white text-amber-800 shadow-sm' : 'text-amber-600'}`}>Full Day</button>
                  <button type="button" onClick={() => setTimeOffHalfDay(true)} className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${timeOffHalfDay ? 'bg-white text-amber-800 shadow-sm' : 'text-amber-600'}`}>Half Day</button>
                </div>
              )}
            </div>
          </div>
          <div className={`grid grid-cols-1 gap-3 ${timeOffMode === 'period' ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
            <div>
              <label className="block text-xs font-medium text-amber-700 mb-1">{timeOffMode === 'period' ? 'Start Date' : 'Date'}</label>
              <input type="date" value={timeOffDate} onChange={e => setTimeOffDate(e.target.value)} min="2020-01-01" max="2100-12-31" className="w-full px-3 py-2 border border-amber-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 bg-white" required />
            </div>
            {timeOffMode === 'period' && (
              <div>
                <label className="block text-xs font-medium text-amber-700 mb-1">End Date</label>
                <input type="date" value={timeOffEndDate} onChange={e => setTimeOffEndDate(e.target.value)} min={timeOffDate} max="2100-12-31" className="w-full px-3 py-2 border border-amber-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 bg-white" required />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-amber-700 mb-1">Reason</label>
              <select value={timeOffCategory} onChange={e => setTimeOffCategory(e.target.value as TimeOffCategory)} className="w-full px-3 py-2 border border-amber-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 bg-white">
                {TIME_OFF_CATEGORIES.map(c => (<option key={c.value} value={c.value}>{c.label}</option>))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-amber-700 mb-1">Note (optional)</label>
              <input type="text" value={timeOffReason} onChange={e => setTimeOffReason(e.target.value)} placeholder="Additional details" className="w-full px-3 py-2 border border-amber-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 bg-white" />
            </div>
          </div>
          {timeOffMode === 'period' && timeOffDate && timeOffEndDate && timeOffEndDate >= timeOffDate && (() => {
            const allDays = getDatesInRange(timeOffDate, timeOffEndDate);
            const workingDays = allDays.filter(d => {
              const day = new Date(d + 'T12:00:00').getDay();
              return day !== 0 && day !== 6;
            });
            const skipped = allDays.length - workingDays.length;
            return (
              <p className="text-xs text-amber-600 mt-2">
                {workingDays.length} working day(s) will be deducted{skipped > 0 ? ` (${skipped} weekend day${skipped > 1 ? 's' : ''} excluded)` : ''}
              </p>
            );
          })()}
          {coverageWarnings.length > 0 && (
            <div className="mt-3 px-3 py-2.5 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-xs font-medium text-red-800 mb-1.5">⚠️ Your shift will be understaffed on these days:</p>
              {coverageWarnings.map((w, i) => (
                <div key={i} className="text-[11px] text-red-700 mb-1">
                  <strong>{w.date}</strong> — {w.shiftName} will have {w.afterCount}/{w.required} agents.
                  {w.teammates.length > 0 && (
                    <span> Ask {w.teammates.join(' or ')} to cover for you.</span>
                  )}
                </div>
              ))}
              <p className="text-[11px] text-red-600 mt-1.5">Please arrange coverage with a teammate before submitting, or your request may be delayed.</p>
            </div>
          )}
          <div className="flex gap-2 mt-3">
            <button type="button" onClick={() => { setShowForm(false); setTimeOffDate(''); setTimeOffEndDate(''); setTimeOffMode('single'); }} className="px-3 py-1.5 text-sm text-amber-700 hover:bg-amber-100 rounded-lg">Cancel</button>
            <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 text-sm font-medium text-white bg-amber-600 rounded-lg hover:bg-amber-700 disabled:opacity-60 disabled:cursor-not-allowed">{isSubmitting ? 'Submitting…' : 'Submit'}</button>
          </div>
        </form>
      )}

      {/* Admins see requests on the left and the team schedule on the right,
          so they can review a request and check that day's coverage without
          scrolling. Agents keep their own calendar and request lists (their
          only place to track/cancel them). */}
      {isApprover ? (
        <div className="grid grid-cols-1 lg:grid-cols-[16rem_minmax(0,1fr)] gap-4 items-start">
          {/* Left: pending requests (stays in view while the calendar scrolls) */}
          <div className="lg:sticky lg:top-6 self-start">
            <div className="bg-white rounded-xl border border-amber-200 overflow-hidden">
              <div className="px-4 py-3 bg-amber-50 border-b border-amber-200 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-amber-800">
                  Pending Requests{pendingApprovals.length > 0 ? ` (${pendingApprovals.length})` : ''}
                </h3>
                {pendingApprovals.length > 0 && <span className="text-[11px] text-amber-600">Oldest first</span>}
              </div>
              {pendingApprovals.length > 0 ? (
                <div className="divide-y divide-gray-50 max-h-[70vh] overflow-y-auto">
                  {pendingApprovals.map(to => {
                    const agent = state.users.find(u => u.id === to.userId);
                    const catInfo = getCategoryInfo(to.category);
                    const shortages = getShortageInfo(to);
                    const isFocused = focusDate === to.date;
                    return (
                      <div
                        key={to.id}
                        onClick={() => jumpToDate(to.date)}
                        title="Jump to this day on the calendar"
                        className={`px-4 py-3 cursor-pointer transition-colors ${isFocused ? 'bg-amber-50 ring-1 ring-inset ring-amber-300' : 'hover:bg-amber-50/50'}`}
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-full flex items-center justify-center text-white text-xs font-medium shrink-0" style={{ backgroundColor: agent?.color || '#6366f1' }}>
                            {agent?.name?.[0]}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-gray-900 truncate">{agent?.name}</p>
                            <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                              <span className="text-xs text-gray-500">{to.date}</span>
                              <span className={`px-1.5 py-0.5 text-[9px] font-medium rounded ${catInfo.color}`}>{catInfo.label}</span>
                              {to.halfDay && <span className="px-1.5 py-0.5 text-[9px] font-medium rounded text-indigo-700 bg-indigo-50">½ day</span>}
                            </div>
                            {to.reason && <p className="text-xs text-gray-400 mt-0.5 truncate">– {to.reason}</p>}
                            {to.createdAt && (
                              <p className="text-[11px] text-gray-400 mt-0.5">
                                🕑 {format(new Date(to.createdAt), "MMM d 'at' h:mm a")}
                              </p>
                            )}
                          </div>
                        </div>
                        {shortages.length > 0 && (
                          <div className="mt-2 px-2.5 py-1.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-700">
                            ⚠️ Approving will leave {shortages.map(s => `${s.shiftName} with ${s.afterCount}/${s.required} agents`).join(', ')} — replacement needed
                          </div>
                        )}
                        <div className="flex items-center gap-2 mt-2.5" onClick={e => e.stopPropagation()}>
                          <button onClick={() => openEdit(to)} title="Edit this request" className="flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-gray-600 bg-gray-50 border border-gray-200 rounded-lg hover:bg-gray-100">
                            <Pencil className="w-3 h-3" />
                            Edit
                          </button>
                          <button onClick={() => handleAdminDelete(to)} title="Delete this request so the agent can re-request the date" className="flex items-center justify-center px-2 py-1.5 text-gray-400 bg-gray-50 border border-gray-200 rounded-lg hover:text-red-600 hover:bg-red-50">
                            <Trash2 className="w-3 h-3" />
                          </button>
                          <button onClick={() => handleReject(to.id)} className="flex-1 flex items-center justify-center gap-1 px-3 py-1.5 text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100">
                            <X className="w-3 h-3" />
                            Reject
                          </button>
                          <button onClick={() => handleApprove(to.id)} className="flex-1 flex items-center justify-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-green-600 rounded-lg hover:bg-green-700">
                            <Check className="w-3 h-3" />
                            Approve
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="px-4 py-10 text-sm text-gray-400 text-center">🎉 No pending requests — you're all caught up.</p>
              )}
            </div>
          </div>

          {/* Right: team schedule / calendar */}
          <div className="min-w-0">
            <ScheduleView focusDate={focusDate} focusToken={focusToken} />
          </div>
        </div>
      ) : (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Left: Calendar */}
        <div>
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 bg-gray-50 border-b border-gray-200">
              <button onClick={() => setCalendarDate(addMonths(calendarDate, -1))} className="p-1.5 hover:bg-gray-200 rounded-lg"><ChevronLeft className="w-4 h-4 text-gray-600" /></button>
              <div className="flex items-center gap-3">
                <span className="text-sm font-semibold text-gray-900">{formatMonthYear(calendarDate)}</span>
                <button onClick={() => setCalendarDate(new Date())} className="px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200 rounded-lg">Today</button>
              </div>
              <button onClick={() => setCalendarDate(addMonths(calendarDate, 1))} className="p-1.5 hover:bg-gray-200 rounded-lg"><ChevronRight className="w-4 h-4 text-gray-600" /></button>
            </div>
            <div className="grid grid-cols-7 bg-gray-50 border-b border-gray-200">
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => (
                <div key={d} className="px-1 py-2 text-xs font-medium text-gray-500 text-center uppercase">{d}</div>
              ))}
            </div>
            <div>
              <div className="grid grid-cols-7 gap-px bg-gray-200">
                {calDays.map(day => {
                  const dateStr = formatDate(day);
                  // Ignore rejected records here: a rejected day is effectively free
                  // again (it stays visible in the Rejected list below) and must be
                  // re-requestable. After resubmission this picks the new pending one.
                  const dayOffs = activeDayOffs(myTimeOffs, state.currentUser.id, dateStr);
                  const timeOff = dayOffs[0];
                  const dayFull = dayOffUsed(myTimeOffs, state.currentUser.id, dateStr) >= 1;
                  const dayShifts = myShifts.filter(s => s.date === dateStr);
                  const inMonth = isSameMonth(day, calendarDate);
                  const isCurrentDay = isToday(day);
                  const teamTimeOffs = state.timeOffs
                    .filter(t => t.date === dateStr && t.userId !== state.currentUser.id && (t.status || 'approved') !== 'rejected')
                    .map(t => ({ to: t, user: state.users.find(u => u.id === t.userId), cat: getCategoryInfo(t.category) }))
                    .filter(x => !!x.user)
                    .sort((a, b) => a.user!.name.localeCompare(b.user!.name));
                  const visibleTeam = teamTimeOffs.slice(0, 3);
                  const moreTeam = teamTimeOffs.length - visibleTeam.length;
                  return (
                    <div key={dateStr} className={`bg-white min-h-[60px] sm:min-h-[80px] ${isCurrentDay ? 'bg-indigo-50/30' : ''} ${!inMonth ? 'opacity-40' : ''} ${timeOff ? 'bg-amber-50/50' : ''}`}>
                      <div className="px-2 py-1 flex items-center justify-between">
                        <span className={`text-xs font-semibold ${isCurrentDay ? 'w-5 h-5 bg-indigo-600 text-white rounded-full flex items-center justify-center text-[10px]' : 'text-gray-500'}`}>{formatDayNum(day)}</span>
                        {inMonth && !dayFull && (
                          <button onClick={() => handleCalendarDayClick(dateStr)} title={timeOff ? 'Request the other half day' : 'Request this day off'} className="p-0.5 text-gray-300 hover:text-amber-500 hover:bg-amber-50 rounded transition-colors opacity-0 hover:opacity-100 focus:opacity-100">
                            <Plus className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      {dayOffs.length > 0 && (
                        <div className="px-1">
                          {dayOffs.map(d => {
                            const catInfo = getCategoryInfo(d.category);
                            return (
                              <div key={d.id} className={`text-[9px] font-medium rounded px-1 py-0.5 mb-0.5 truncate flex items-center gap-0.5 ${catInfo.color}`}>
                                <span className="truncate">{(d.status || 'approved') === 'pending' ? '⏳ ' : ''}{d.halfDay ? '½ ' : ''}{catInfo.label}</span>
                                {inMonth && <button onClick={() => handleRemove(d.id)} title="Cancel this request" className="shrink-0 hover:text-red-600"><X className="w-2.5 h-2.5" /></button>}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <div className="px-1 pb-1 space-y-0.5">
                        {dayShifts.slice(0, 2).map(s => (
                          <div key={s.id} className="rounded px-1 py-0.5 text-[9px] font-medium text-white truncate" style={{ backgroundColor: s.color }}>{s.name}</div>
                        ))}
                      </div>
                      {teamTimeOffs.length > 0 && (
                        <div className="relative group px-1 pb-1">
                          <div className="flex items-center gap-0.5">
                            <div className="flex -space-x-1">
                              {visibleTeam.map(({ to, user }) => {
                                const isPending = (to.status || 'approved') === 'pending';
                                return (
                                  <div
                                    key={to.id}
                                    className={`w-4 h-4 rounded-full border ${isPending ? 'border-amber-400 ring-1 ring-amber-200' : 'border-white'} flex items-center justify-center text-white text-[8px] font-medium`}
                                    style={{ backgroundColor: user!.color }}
                                  >
                                    {user!.name[0]}
                                  </div>
                                );
                              })}
                            </div>
                            {moreTeam > 0 && (
                              <span className="text-[9px] font-medium text-gray-500 ml-0.5">+{moreTeam}</span>
                            )}
                          </div>
                          <div className="hidden group-hover:block absolute z-50 left-0 bottom-full mb-1 min-w-[180px] max-w-[260px] bg-gray-900 text-white rounded-lg shadow-lg p-2 space-y-1 pointer-events-none">
                            <div className="text-[10px] font-semibold text-gray-300 uppercase tracking-wider mb-1">{format(parseISO(dateStr), 'EEE, MMM d')}</div>
                            {teamTimeOffs.map(({ to, user, cat }) => {
                              const isPending = (to.status || 'approved') === 'pending';
                              return (
                                <div key={to.id} className="flex items-start gap-1.5 text-[11px]">
                                  <div className="w-3.5 h-3.5 rounded-full flex items-center justify-center text-white text-[8px] font-medium shrink-0 mt-0.5" style={{ backgroundColor: user!.color }}>
                                    {user!.name[0]}
                                  </div>
                                  <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-1 flex-wrap">
                                      <span className="font-medium">{user!.name}</span>
                                      <span className="text-[10px] text-gray-300">{to.halfDay ? '½ day' : ''} {cat.label}</span>
                                      <span className={`text-[9px] px-1 py-0 rounded-full ${isPending ? 'bg-amber-500/30 text-amber-200' : 'bg-emerald-500/30 text-emerald-200'}`}>
                                        {isPending ? 'Pending' : 'Approved'}
                                      </span>
                                    </div>
                                    {to.reason && <div className="text-[10px] text-gray-300 italic truncate">{to.reason}</div>}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Legend */}
          <div className="flex flex-wrap gap-3 mt-3">
            {TIME_OFF_CATEGORIES.map(c => (
              <div key={c.value} className="flex items-center gap-1.5 text-[10px] text-gray-500">
                <div className={`w-2.5 h-2.5 rounded-sm ${c.color.split(' ')[1]}`} />
                {c.label}
              </div>
            ))}
          </div>

          {/* Public Holidays */}
          {state.currentUser.country && (() => {
            const holidays = getHolidays(state.currentUser.country!, now.getFullYear())
              .filter(h => h.date >= format(now, 'yyyy-MM-dd')).slice(0, 5);
            if (holidays.length === 0) return null;
            return (
              <div className="mt-4 bg-purple-50 rounded-xl border border-purple-200 p-4">
                <h3 className="text-sm font-medium text-purple-700 mb-2">Upcoming Public Holidays ({getCountryName(state.currentUser.country!)})</h3>
                <div className="flex flex-wrap gap-2">
                  {holidays.map(h => (
                    <div key={h.date} className="flex items-center gap-2 px-3 py-1.5 bg-white border border-purple-200 rounded-lg text-sm">
                      <span className="text-purple-700 font-medium">{format(parseISO(h.date), 'MMM d')}</span>
                      <span className="text-purple-500">{h.name}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>

        {/* Right: Lists */}
        <div className="space-y-4">
          {/* Pending */}
          {pending.length > 0 && (
            <div className="bg-white rounded-xl border border-amber-200 overflow-hidden">
              <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200">
                <h3 className="text-sm font-semibold text-amber-800">Pending Approval ({pending.length})</h3>
              </div>
              <div className="divide-y divide-gray-50">
                {pending.map(to => {
                  const catInfo = getCategoryInfo(to.category);
                  return (
                    <div key={to.id} className="flex items-center justify-between px-4 py-2.5">
                      <div className="flex items-center gap-2 text-sm">
                        <span className="text-gray-800 font-medium">{format(parseISO(to.date), 'EEE, MMM d')}</span>
                        <span className={`px-1.5 py-0.5 text-[10px] font-medium rounded ${catInfo.color}`}>{catInfo.label}</span>
                        {to.halfDay && <span className="px-1.5 py-0.5 text-[10px] font-medium rounded text-indigo-700 bg-indigo-50">½</span>}
                        <span className="px-1.5 py-0.5 text-[10px] font-medium rounded text-amber-700 bg-amber-100">⏳ Pending</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button onClick={() => openEdit(to)} title="Edit this request" className="p-0.5 text-gray-300 hover:text-indigo-600"><Pencil className="w-3.5 h-3.5" /></button>
                        <button onClick={() => handleRemove(to.id)} title="Cancel this request" className="p-0.5 text-gray-300 hover:text-red-500"><X className="w-3.5 h-3.5" /></button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Upcoming approved */}
          {approvedUpcoming.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-100">
                <h3 className="text-sm font-semibold text-gray-900">Upcoming Days Off ({approvedUpcoming.length})</h3>
              </div>
              <div className="divide-y divide-gray-50">
                {approvedUpcoming.map(to => {
                  const catInfo = getCategoryInfo(to.category);
                  return (
                    <div key={to.id} className="flex items-center justify-between px-4 py-2.5">
                      <div className="flex items-center gap-2 text-sm">
                        <span className="text-gray-800 font-medium">{format(parseISO(to.date), 'EEE, MMM d')}</span>
                        <span className={`px-1.5 py-0.5 text-[10px] font-medium rounded ${catInfo.color}`}>{catInfo.label}</span>
                        {to.halfDay && <span className="px-1.5 py-0.5 text-[10px] font-medium rounded text-indigo-700 bg-indigo-50">½</span>}
                        {to.reason && <span className="text-gray-400 text-xs">– {to.reason}</span>}
                      </div>
                      <div className="flex items-center gap-1">
                        <button onClick={() => openEdit(to)} title="Edit this day off" className="p-0.5 text-gray-300 hover:text-indigo-600"><Pencil className="w-3.5 h-3.5" /></button>
                        <button onClick={() => handleRemove(to.id)} title="Cancel this request" className="p-0.5 text-gray-300 hover:text-red-500"><X className="w-3.5 h-3.5" /></button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Past days off */}
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="px-4 py-2.5 border-b border-gray-100">
              <h3 className="text-sm font-semibold text-gray-900">Past Days Off ({past.length})</h3>
            </div>
            {past.length > 0 ? (
              <div className="max-h-48 overflow-y-auto divide-y divide-gray-50">
                {past.map(to => {
                  const catInfo = getCategoryInfo(to.category);
                  return (
                    <div key={to.id} className="flex items-center gap-2 px-4 py-2 text-sm text-gray-500">
                      <span>{format(parseISO(to.date), 'MMM d, yyyy')}</span>
                      <span className={`px-1.5 py-0.5 text-[9px] font-medium rounded ${catInfo.color}`}>{catInfo.label}</span>
                      {to.halfDay && <span className="text-[9px] text-indigo-600">½</span>}
                      {to.reason && <span className="text-xs text-gray-400">– {to.reason}</span>}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="px-4 py-4 text-sm text-gray-400 text-center">No past days off</p>
            )}
          </div>

          {/* Rejected */}
          {rejected.length > 0 && (
            <div className="bg-white rounded-xl border border-red-200 overflow-hidden">
              <div className="px-4 py-2.5 bg-red-50 border-b border-red-200">
                <h3 className="text-sm font-semibold text-red-700">Rejected ({rejected.length})</h3>
              </div>
              <div className="divide-y divide-gray-50">
                {rejected.map(to => (
                  <div key={to.id} className="flex items-center gap-2 px-4 py-2 text-sm text-gray-400 line-through">
                    <span>{format(parseISO(to.date), 'MMM d, yyyy')}</span>
                    {to.reason && <span className="text-xs">– {to.reason}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Team Days Off */}
          {teamDaysOff.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-100">
                <h3 className="text-sm font-semibold text-gray-900">Team Days Off</h3>
              </div>
              <div className="max-h-48 overflow-y-auto divide-y divide-gray-50">
                {teamDaysOff.map(to => {
                  const agent = state.users.find(u => u.id === to.userId);
                  return (
                    <div key={to.id} className="flex items-center justify-between px-4 py-2">
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 rounded-full flex items-center justify-center text-white text-[10px] font-medium" style={{ backgroundColor: agent?.color || '#6366f1' }}>{agent?.name?.[0]}</div>
                        <span className="text-sm text-gray-700">{agent?.name}</span>
                        {to.halfDay && <span className="text-[9px] px-1 py-0.5 text-indigo-700 bg-indigo-50 rounded font-medium">½</span>}
                        {to.status === 'pending' && <span className="text-[9px] px-1.5 py-0.5 text-amber-700 bg-amber-50 rounded font-medium">Pending</span>}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-gray-500">{format(parseISO(to.date), 'MMM d')}</span>
                        {isApprover && (
                          <button onClick={() => handleAdminDelete(to)} title={`Delete ${agent?.name}'s request`} className="p-0.5 text-gray-300 hover:text-red-500">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {/* Edit an already-submitted request */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !editSaving && setEditing(null)}>
          <div className="w-full max-w-md bg-white rounded-xl shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100">
              <div>
                <h3 className="text-sm font-semibold text-gray-900">Edit day off</h3>
                <p className="text-xs text-gray-500">
                  {format(parseISO(editing.date), 'EEEE, MMM d, yyyy')}
                  {editing.userId !== state.currentUser.id && ` · ${state.users.find(u => u.id === editing.userId)?.name || ''}`}
                </p>
              </div>
              <button onClick={() => setEditing(null)} className="p-1 text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
            </div>

            <div className="px-5 py-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">Length</label>
                <div className="inline-flex items-center gap-1 bg-gray-100 rounded-lg p-0.5">
                  <button type="button" onClick={() => setEditHalfDay(false)} className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${!editHalfDay ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500'}`}>Full Day</button>
                  <button type="button" onClick={() => setEditHalfDay(true)} className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${editHalfDay ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500'}`}>Half Day</button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">Reason</label>
                <select value={editCategory} onChange={e => setEditCategory(e.target.value as TimeOffCategory)} className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400">
                  {TIME_OFF_CATEGORIES.map(c => (<option key={c.value} value={c.value}>{c.label}</option>))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">Note (optional)</label>
                <input type="text" value={editReason} onChange={e => setEditReason(e.target.value)} placeholder="Additional details" className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400" />
              </div>

              {(editing.status || 'approved') === 'approved' && !!editing.halfDay !== editHalfDay && (
                <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
                  {editHalfDay
                    ? '⚠️ Switching an approved full day to a half day means you stay on shift — your admin may need to put you back on that day\'s roster.'
                    : '⚠️ Switching to a full day will take you off that day\'s shifts. Your admin is notified.'}
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2 px-5 py-3 border-t border-gray-100">
              <button onClick={() => setEditing(null)} disabled={editSaving} className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-lg">Cancel</button>
              <button onClick={handleSaveEdit} disabled={editSaving} className="px-4 py-1.5 text-sm font-medium text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-60">{editSaving ? 'Saving…' : 'Save changes'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
