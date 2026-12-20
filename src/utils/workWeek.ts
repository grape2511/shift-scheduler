import type { PartialCoverage, Shift, TimeOff, User } from '../types';

export const MIN_DAYS_PER_WEEK = 5;
export const MIN_HOURS_PER_DAY = 8;

const DAY = 1440;

function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function addDays(date: string, n: number): string {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
}

/** Monday–Sunday dates of the week containing `date`. */
export function weekDatesOf(date: string): string[] {
  const dow = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 7 }, (_, i) => addDays(date, i - dow));
}

/**
 * The [start, end] an agent covers on a shift, in wall-clock minutes from
 * midnight of the shift's date (end can pass 1440 on overnight shifts).
 * Wall-clock on purpose: the night the clocks change is still an 8-hour shift.
 */
export function coverageMinutes(shift: Shift, partial?: Pick<PartialCoverage, 'startTime' | 'endTime'>): [number, number] {
  const start = toMin(shift.startTime);
  const dur = (toMin(shift.endTime) - start + DAY) % DAY || DAY;
  if (!partial) return [start, start + dur];
  const from = Math.min((toMin(partial.startTime) - start + DAY) % DAY, dur);
  const to = Math.min((toMin(partial.endTime) - start + DAY) % DAY || DAY, dur);
  return [start + from, start + (to > from ? to : dur)];
}

function unionMinutes(pieces: [number, number][]): number {
  let total = 0;
  let reach = -Infinity;
  for (const [a, b] of [...pieces].sort((x, y) => x[0] - y[0])) {
    total += Math.max(0, b - Math.max(a, reach));
    reach = Math.max(reach, b);
  }
  return total;
}

/**
 * Scheduled hours per date. Overlapping pieces count once. A day split across
 * midnight (20:00–00:00, then 00:00–04:00 on the next date's shift) counts
 * toward the day it started on, unless the next date is a full day by itself.
 */
export function scheduledHours(agentId: string, dates: string[], shifts: Shift[], partials: PartialCoverage[]): Map<string, number> {
  const all = [addDays(dates[0], -1), ...dates, addDays(dates[dates.length - 1], 1)];
  const pieces = new Map<string, [number, number][]>(all.map(d => [d, []]));
  for (const s of shifts) {
    const list = pieces.get(s.date);
    if (!list || !s.assignedAgentIds.includes(agentId)) continue;
    list.push(coverageMinutes(s, partials.find(p => p.shiftId === s.id && p.userId === agentId)));
  }

  const full = MIN_HOURS_PER_DAY * 60;
  for (let i = 0; i < all.length - 1; i++) {
    const today = pieces.get(all[i])!;
    const next = pieces.get(all[i + 1])!;
    if (today.length === 0 || unionMinutes(today) >= full || unionMinutes(next) >= full) continue;
    const end = Math.max(...today.map(p => p[1]));
    const k = next.findIndex(p => p[0] + DAY === end);
    if (k < 0) continue;
    const [a, b] = next.splice(k, 1)[0];
    today.push([a + DAY, b + DAY]);
  }
  return new Map(dates.map(d => [d, unionMinutes(pieces.get(d)!) / 60]));
}

export interface WeekStanding {
  /** Days that count: 8+ scheduled hours (4+ on an approved half day off). */
  days: number;
  /** Days with some hours scheduled, but not enough to count. */
  shortDays: { date: string; hours: number; needed: number }[];
  /** 5, less approved time off. */
  min: number;
  countedDates: Set<string>;
}

/** Where an agent stands against "5 days of 8 hours" in the week of `date`. */
export function weekStanding(
  agent: Pick<User, 'id' | 'flexibleHours'>,
  date: string,
  shifts: Shift[],
  partials: PartialCoverage[],
  timeOffs: TimeOff[],
): WeekStanding {
  const dates = weekDatesOf(date);
  const off = timeOffs.filter(t => t.userId === agent.id && (t.status || 'approved') === 'approved' && dates.includes(t.date));
  const hours = scheduledHours(agent.id, dates, shifts, partials);
  const countedDates = new Set<string>();
  const shortDays: WeekStanding['shortDays'] = [];
  for (const d of dates) {
    const h = hours.get(d)!;
    if (h <= 0) continue;
    // ½ day off → 4h needed; two approved halves → the whole day is off.
    const offAmt = Math.min(1, off.filter(t => t.date === d).reduce((sum, t) => sum + (t.halfDay ? 0.5 : 1), 0));
    const needed = MIN_HOURS_PER_DAY * (1 - offAmt);
    // Flexible-hours agents have no fixed day length, so any day they work counts.
    if (agent.flexibleHours || h >= needed) countedDates.add(d);
    else shortDays.push({ date: d, hours: h, needed });
  }
  const min = Math.max(0, MIN_DAYS_PER_WEEK - off.reduce((sum, t) => sum + (t.halfDay ? 0.5 : 1), 0));
  return { days: countedDates.size, shortDays, min, countedDates };
}

export function formatHours(h: number): string {
  return `${Math.round(h * 10) / 10}h`;
}

/**
 * Message to show when an agent's own change of hours would take them under
 * the weekly minimum; null when it's fine. A change that doesn't lower their
 * count is always allowed, so someone already short can still fix their week.
 */
export function hoursChangeBlock(
  agent: Pick<User, 'id' | 'flexibleHours'>,
  dates: string[],
  before: { shifts: Shift[]; partials: PartialCoverage[] },
  after: { shifts: Shift[]; partials: PartialCoverage[] },
  timeOffs: TimeOff[],
): string | null {
  if (agent.flexibleHours) return null;
  for (const monday of new Set(dates.map(d => weekDatesOf(d)[0]))) {
    const was = weekStanding(agent, monday, before.shifts, before.partials, timeOffs);
    const now = weekStanding(agent, monday, after.shifts, after.partials, timeOffs);
    if (now.days >= now.min || now.days >= was.days) continue;
    const short = now.shortDays.find(s => was.countedDates.has(s.date));
    return (
      (short ? `This would leave you with only ${formatHours(short.hours)} on ${short.date}. A working day is at least ${short.needed} hours.\n\n` : '') +
      `You'd have ${now.days} full day${now.days === 1 ? '' : 's'} in the week of ${monday}, and you need at least ${now.min}.\n\n` +
      `• Splitting your day? First join the other shift for the remaining hours, then shorten this one.\n\n` +
      `• Need the time off? Request a half or full day from the Days Off tab.`
    );
  }
  return null;
}
