import type { PartialCoverage, Shift, TimeOff, User } from '../types';
import { NON_SUPPORT_SHIFTS } from './tasks';
import { weekStanding } from './workWeek';

export const FINANCE_SPECIALIST = 'Finance Specialist';

export function isFinanceSpecialist(user: Pick<User, 'labels'> | undefined): boolean {
  return !!user?.labels?.includes(FINANCE_SPECIALIST);
}

/**
 * Support shifts on `date` that would be left with NO finance specialist if
 * `agentId` came off them. Empty unless the agent is a finance specialist who
 * is currently the only one on that shift. Finance / Compliance shifts don't
 * need the role, so they're skipped.
 */
export function financeGapShifts(agentId: string, date: string, shifts: Shift[], users: User[]): Shift[] {
  if (!isFinanceSpecialist(users.find(u => u.id === agentId))) return [];
  return shifts.filter(s =>
    s.date === date &&
    !NON_SUPPORT_SHIFTS.has(s.name) &&
    s.assignedAgentIds.includes(agentId) &&
    !s.assignedAgentIds.some(id => id !== agentId && isFinanceSpecialist(users.find(u => u.id === id)))
  );
}

export interface LeaveEval {
  /** Non-null when the agent may NOT leave — show this to the agent. */
  blockedMessage: string | null;
  /** Full (8+ hour) days the agent would still work that week afterwards. */
  weeklyDayCount: number;
  /** Weekly minimum after crediting approved days off (normally 5). */
  weeklyAdjustedMin: number;
}

/**
 * Decide whether the current agent may remove themselves from `shift`.
 *
 * Rules:
 *  -. A Compliance Team shift is an extra, self-managed session outside the
 *     weekly obligation, so leaving one is always allowed.
 *  0. A finance specialist can't leave a shift that has no other finance
 *     specialist on it.
 *  1. A shift can't drop below its required headcount.
 *  2. Every agent owes 5 days of at least 8 hours a week. Approved time off
 *     lowers that by its size. Leaving a shift that doesn't cost a full day
 *     is fine even when the agent is already short. Flexible-hours agents are
 *     exempt — they clock in freely and owe no fixed number of scheduled days.
 *
 * `next` is the schedule after any other change made in the same step (a switch
 * onto another shift), so those hours are counted too.
 *
 * The weekly minimum is a per-week rule, so a cross-week duty swap (cover a
 * teammate's Saturday, they cover yours next week) legitimately trips it —
 * that's why the block message steers agents to the Swap feature, which trades
 * two shifts atomically and never hits this guard.
 */
export function evalSelfLeave(
  shift: Shift,
  agentId: string,
  shifts: Shift[],
  timeOffs: TimeOff[],
  users: User[],
  partials: PartialCoverage[],
  next?: { shifts: Shift[]; partials: PartialCoverage[] },
): LeaveEval {
  const minRequired = shift.requiredAgents || 1;
  const afterCount = shift.assignedAgentIds.length - 1;

  // Full working days (8+ hours) in this shift's week, before and after.
  const agent = users.find(u => u.id === agentId) || { id: agentId, flexibleHours: false };
  const without = (next?.shifts || shifts).map(s =>
    s.id === shift.id ? { ...s, assignedAgentIds: s.assignedAgentIds.filter(id => id !== agentId) } : s
  );
  const before = weekStanding(agent, shift.date, shifts, partials, timeOffs);
  const after = weekStanding(agent, shift.date, without, next?.partials || partials, timeOffs);
  const weeklyDayCount = after.days;
  const weeklyAdjustedMin = after.min;

  // A Compliance Team shift is an extra, self-managed session that sits outside
  // the weekly support obligation — an agent can always step out of one.
  if (shift.name === 'Compliance Team') {
    return { blockedMessage: null, weeklyDayCount, weeklyAdjustedMin };
  }

  // Rule 0: finance coverage.
  if (financeGapShifts(agentId, shift.date, [shift], users).length > 0) {
    return {
      blockedMessage:
        `Cannot leave — you're the only finance specialist on this shift. ` +
        `Swap with another finance specialist, or ask an admin to arrange cover first.`,
      weeklyDayCount,
      weeklyAdjustedMin,
    };
  }

  // Rule 1: headcount.
  if (afterCount < minRequired) {
    return {
      blockedMessage: `Cannot leave — this shift needs at least ${minRequired} agents and would only have ${afterCount}.`,
      weeklyDayCount,
      weeklyAdjustedMin,
    };
  }

  // Rule 2: weekly minimum (skipped when this exact day is an approved day off).
  const hasApprovedDayOff = timeOffs.some(t =>
    t.userId === agentId && t.date === shift.date && (t.status || 'approved') === 'approved'
  );
  // Flexible-hours agents clock in freely and owe no fixed number of scheduled
  // days, so the weekly minimum doesn't apply to them (same as hoursChangeBlock).
  if (!agent.flexibleHours && !hasApprovedDayOff && weeklyDayCount < weeklyAdjustedMin && weeklyDayCount < before.days) {
    return {
      blockedMessage:
        `Leaving this shift would drop you to ${weeklyDayCount} full days (8+ hours) that week — you need at least ${weeklyAdjustedMin}.\n\n` +
        `• Trading with a teammate? Don't use Leave. Open this shift and pick "Swap Shift with Teammate" — that trades this shift for one of theirs, takes effect the moment they accept, and needs no admin. It also handles trades across different weeks (e.g. you cover their Saturday, they cover yours next week).\n\n` +
        `• Just want a different shift? Open this shift and pick "Switch to another shift". Your hours that day still need to add up to 8.\n\n` +
        `• Need the day off entirely? Request it from the Days Off tab so an admin can approve it.`,
      weeklyDayCount,
      weeklyAdjustedMin,
    };
  }

  return { blockedMessage: null, weeklyDayCount, weeklyAdjustedMin };
}
