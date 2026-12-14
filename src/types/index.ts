export type Role = 'admin' | 'team-lead' | 'agent';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  color: string;
  country?: string;
  timezone?: string;
  enabledHolidayCountries?: string[]; // admin only: which countries' holidays to show on calendar
  ptoAllowance?: number; // annual paid days off
  sickDaysAllowance?: number; // annual sick days (default 7)
  startDate?: string; // YYYY-MM-DD employment start; allowances are prorated in the start year
  holidaysDeductPto?: boolean; // whether religious/public holidays count against PTO (default true)
  label?: string; // deprecated, kept for backwards compat
  labels?: string[]; // multiple labels from predefined list
  slackWebhookUrl?: string;
  slackMissedClockInWebhookUrl?: string; // optional: routes ONLY missed clock-in alerts to a separate channel; falls back to slackWebhookUrl when unset
  slackNotifications?: Record<string, boolean>;
  active?: boolean; // default true
  flexibleHours?: boolean; // no fixed schedule: clocks in/out freely, each session becomes a 'Compliance Team' shift
  canEditOwnHours?: boolean; // agent may change the start/end time of their own shifts (set per agent in the DB)
}

export interface Shift {
  id: string;
  name: string;
  date: string; // ISO date string YYYY-MM-DD
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  timezone: string;
  assignedAgentIds: string[];
  recurring: 'none' | 'daily' | 'weekly' | 'forever-daily' | 'forever-weekly' | 'weekdays' | 'weekends' | 'weekend-rotation';
  recurringGroupId?: string;
  requiredAgents: number;
  color: string;
  notes?: string;
}

export type TimeOffCategory = 'personal' | 'sick' | 'vacation' | 'family' | 'religious' | 'other';

export const TIME_OFF_CATEGORIES: { value: TimeOffCategory; label: string; color: string }[] = [
  { value: 'vacation', label: 'Vacation', color: 'text-blue-700 bg-blue-50' },
  { value: 'sick', label: 'Sick Day', color: 'text-red-700 bg-red-50' },
  { value: 'personal', label: 'Personal', color: 'text-purple-700 bg-purple-50' },
  { value: 'family', label: 'Family / Emergency', color: 'text-amber-700 bg-amber-50' },
  { value: 'religious', label: 'Religious / Public Holiday', color: 'text-teal-700 bg-teal-50' },
  { value: 'other', label: 'Other', color: 'text-gray-700 bg-gray-100' },
];

export type TimeOffStatus = 'pending' | 'approved' | 'rejected';

export interface TimeOff {
  id: string;
  userId: string;
  date: string; // ISO date string YYYY-MM-DD
  reason?: string;
  category?: TimeOffCategory;
  status?: TimeOffStatus; // default 'approved' for backwards compat
  halfDay?: boolean; // true = half day (counts as 0.5)
  createdAt?: string; // ISO timestamp of when the request was submitted
}

export interface Notification {
  id: string;
  userId: string;
  message: string;
  timestamp: string;
  read: boolean;
  type: 'assignment' | 'change' | 'info' | 'swap-request';
  swapRequestId?: string;
}

export interface SwapRequest {
  id: string;
  fromShiftId: string;
  toShiftId: string;
  fromAgentId: string;
  toAgentId: string;
  reason?: string;
  status: 'pending' | 'accepted' | 'declined';
  timestamp: string;
}

export interface ClockRecord {
  id: string;
  shiftId: string;
  userId: string;
  clockIn: string | null;  // ISO timestamp
  clockOut: string | null; // ISO timestamp
}

export type ClockCorrectionStatus = 'pending' | 'approved' | 'rejected';

// An agent's request to correct their own clock-in/out for a shift. Stays
// pending until an admin approves (which writes the times to the clock record)
// or rejects. The note explains why they missed / were late.
export interface ClockCorrection {
  id: string;
  shiftId: string;
  userId: string;
  proposedClockIn: string | null;  // ISO timestamp (null = still no clock-in)
  proposedClockOut: string | null; // ISO timestamp
  note?: string;
  status: ClockCorrectionStatus;
  createdAt: string;               // ISO timestamp
  reviewedBy?: string;             // admin user id
  reviewedAt?: string;             // ISO timestamp
}

// Admin note explaining an intentional weekly-coverage shortfall (e.g. a
// cross-week duty swap). Keyed by agent + the Monday of the week it applies to.
export interface CoverageNote {
  userId: string;
  weekStart: string; // YYYY-MM-DD, the Monday of the week
  note: string;
}

// Authoritative per-(shift, agent) task assignment, computed and stored in the
// DB so every client and the Slack roster message read the same value.
export interface ShiftTask {
  shiftId: string;
  userId: string;
  task: string; // 'Dashboard' | 'Intercom' | 'Notion Tasks'
}

// A per-(shift, agent) partial-coverage window. No record = the agent covers the
// full shift; a record means they only cover startTime–endTime (shift timezone).
export interface PartialCoverage {
  shiftId: string;
  userId: string;
  startTime: string; // HH:MM
  endTime: string;   // HH:MM
}

export type ViewMode = 'month' | 'week' | 'day';
