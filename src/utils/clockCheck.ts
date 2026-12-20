import type { ClockRecord, PartialCoverage, Shift, TimeOff, User } from '../types';
import { shiftEndUtcMs } from './clock';
import { coverageMinutes, MIN_HOURS_PER_DAY } from './workWeek';

/** Clocked time may fall this far under the scheduled time before it's flagged. */
export const CLOCK_TOLERANCE_MIN = 15;
// Time to clock out after a shift ends before the day is checked.
const GRACE_MS = 60 * 60_000;

export interface ClockIssue {
  date: string;
  /** 'short': clocked too little. The others can't be verified until corrected. */
  kind: 'short' | 'no-clock-in' | 'no-clock-out';
  clockedHours: number;
  expectedHours: number;
}

/**
 * Finished days on which an agent's real clocked time doesn't back up what they
 * were scheduled for. All of a date's shifts are added together, so a split day
 * passes as long as the total is there. Approved days off are skipped, and an
 * approved half day expects 4 hours.
 */
export function clockIssues(
  agent: Pick<User, 'id' | 'flexibleHours'>,
  dates: string[],
  shifts: Shift[],
  partials: PartialCoverage[],
  timeOffs: TimeOff[],
  records: ClockRecord[],
  nowMs: number = Date.now(),
): ClockIssue[] {
  if (agent.flexibleHours) return [];
  const issues: ClockIssue[] = [];
  for (const date of dates) {
    const mine = shifts.filter(s => s.date === date && s.assignedAgentIds.includes(agent.id));
    if (mine.length === 0) continue;
    const off = timeOffs.filter(t => t.userId === agent.id && t.date === date && (t.status || 'approved') === 'approved');
    // Off the whole day: one full day, or two approved halves.
    if (off.reduce((sum, t) => sum + (t.halfDay ? 0.5 : 1), 0) >= 1) continue;

    let expected = 0;
    let unfinished = false;
    let noIn = false;
    let noOut = false;
    const sessions: [number, number][] = [];
    for (const s of mine) {
      const partial = partials.find(p => p.shiftId === s.id && p.userId === agent.id);
      const [from, to] = coverageMinutes(s, partial);
      const mins = Math.min(to - from, MIN_HOURS_PER_DAY * 60);
      expected += mins;
      // A mistyped end time can make a shift 20 hours long; never wait past 8.
      const fullStart = coverageMinutes(s)[0];
      const endMs = shiftEndUtcMs(s.date, s.startTime, s.endTime, s.timezone) - (coverageMinutes(s)[1] - fullStart - (from + mins - fullStart)) * 60_000;
      if (nowMs < endMs + GRACE_MS) unfinished = true;
      const r = records.find(x => x.shiftId === s.id && x.userId === agent.id);
      if (!r?.clockIn) noIn = true;
      else if (!r.clockOut) noOut = true;
      else sessions.push([new Date(r.clockIn).getTime(), new Date(r.clockOut).getTime()]);
    }
    if (unfinished) continue;
    if (off.length > 0) expected = Math.min(expected, (MIN_HOURS_PER_DAY / 2) * 60);

    // Overlapping sessions count once.
    let clocked = 0;
    let reach = -Infinity;
    for (const [a, b] of sessions.sort((x, y) => x[0] - y[0])) {
      clocked += Math.max(0, b - Math.max(a, reach)) / 60_000;
      reach = Math.max(reach, b);
    }
    if (clocked >= expected - CLOCK_TOLERANCE_MIN) continue;
    issues.push({
      date,
      kind: noOut ? 'no-clock-out' : noIn ? 'no-clock-in' : 'short',
      clockedHours: clocked / 60,
      expectedHours: expected / 60,
    });
  }
  return issues;
}
