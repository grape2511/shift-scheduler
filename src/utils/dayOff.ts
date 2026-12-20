import type { TimeOff } from '../types';

// A day can hold either one full-day request, or up to two half-day requests
// (e.g. ½ vacation + ½ sick). The database enforces the same rule with the
// time_offs_day_capacity trigger — keep the two in step.

const isActive = (t: TimeOff) => (t.status || 'approved') !== 'rejected';
const isApproved = (t: TimeOff) => (t.status || 'approved') === 'approved';
export const dayOffAmount = (t: Pick<TimeOff, 'halfDay'>) => (t.halfDay ? 0.5 : 1);

/** Pending + approved requests an agent has on one date. */
export function activeDayOffs(timeOffs: TimeOff[], userId: string, date: string, excludeId?: string): TimeOff[] {
  return timeOffs.filter(t => t.userId === userId && t.date === date && t.id !== excludeId && isActive(t));
}

/** How much of the day (0, 0.5 or 1) pending + approved requests already take. */
export function dayOffUsed(timeOffs: TimeOff[], userId: string, date: string, excludeId?: string): number {
  return activeDayOffs(timeOffs, userId, date, excludeId).reduce((sum, t) => sum + dayOffAmount(t), 0);
}

/** Would a new request of this size still fit on the day? */
export function dayOffFits(timeOffs: TimeOff[], userId: string, date: string, halfDay: boolean, excludeId?: string): boolean {
  return dayOffUsed(timeOffs, userId, date, excludeId) + (halfDay ? 0.5 : 1) <= 1;
}

/** Approved time off on the day, capped at 1 — two approved halves make a full day off. */
export function approvedDayOffAmount(timeOffs: TimeOff[], userId: string, date: string, excludeId?: string): number {
  const sum = timeOffs
    .filter(t => t.userId === userId && t.date === date && t.id !== excludeId && isApproved(t))
    .reduce((s, t) => s + dayOffAmount(t), 0);
  return Math.min(1, sum);
}

/**
 * Once `to` is approved, is the agent off for the whole day? True for a full day,
 * and for a half day whose other half is already approved.
 */
export function fullDayOnceApproved(timeOffs: TimeOff[], to: TimeOff): boolean {
  return dayOffAmount(to) + approvedDayOffAmount(timeOffs, to.userId, to.date, to.id) >= 1;
}
