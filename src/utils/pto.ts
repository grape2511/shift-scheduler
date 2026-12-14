// Prorating yearly day-off allowances by an agent's start date.

/**
 * Share of `year` the agent is employed for, from their start date to Dec 31.
 * 1 when there is no start date or they started before `year`; 0 for years
 * before they started.
 */
export function startYearFactor(startDate: string | undefined, year: number): number {
  if (!startDate) return 1;
  const startYear = parseInt(startDate.slice(0, 4), 10);
  if (!startYear || startYear < year) return 1;
  if (startYear > year) return 0;
  const dayMs = 86400000;
  const start = Date.UTC(year, parseInt(startDate.slice(5, 7), 10) - 1, parseInt(startDate.slice(8, 10), 10));
  const yearStart = Date.UTC(year, 0, 1);
  const daysInYear = Math.round((Date.UTC(year + 1, 0, 1) - yearStart) / dayMs);
  const daysEmployed = daysInYear - Math.round((start - yearStart) / dayMs); // start day inclusive
  return Math.max(0, Math.min(1, daysEmployed / daysInYear));
}

/** Allowance scaled by `factor`, rounded to the nearest half day. */
export function prorate(allowance: number, factor: number): number {
  if (factor >= 1) return allowance;
  return Math.round(allowance * factor * 2) / 2;
}
