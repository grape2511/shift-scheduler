import { useApp } from '../store/AppContext';
import { clockIssues, CLOCK_TOLERANCE_MIN } from '../utils/clockCheck';
import { formatShortDay } from '../utils/dates';

function hm(hours: number): string {
  const mins = Math.round(hours * 60);
  return `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''}`;
}

/** Admin panel: finished days this week where clocked time falls short of the schedule. */
export function ClockedHoursCheck({ dates }: { dates: string[] }) {
  const { state, activeAgents } = useApp();
  const rows = activeAgents
    .filter(a => a.role !== 'admin')
    .map(agent => ({ agent, issues: clockIssues(agent, dates, state.shifts, state.partials || [], state.timeOffs, state.clockRecords) }))
    .filter(r => r.issues.length > 0)
    .sort((a, b) => b.issues.filter(i => i.kind === 'short').length - a.issues.filter(i => i.kind === 'short').length || b.issues.length - a.issues.length);

  return (
    <div className="mt-4 bg-white rounded-xl border border-gray-200 overflow-hidden">
      <div className="px-4 py-3 border-b border-gray-100">
        <h3 className="text-sm font-semibold text-gray-900">Clocked Hours Check</h3>
        <p className="text-xs text-gray-500">Finished days where clocked time is more than {CLOCK_TOLERANCE_MIN} minutes under the scheduled hours.</p>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-3 text-sm text-gray-500">No issues on finished days this week.</p>
      ) : (
        <div className="max-h-64 overflow-y-auto">
          {rows.map(({ agent, issues }) => (
            <div key={agent.id} className="px-4 py-2 border-b border-gray-50 last:border-0 flex flex-wrap items-center gap-2">
              <div className="w-6 h-6 rounded-full flex items-center justify-center text-white text-[10px] font-medium shrink-0" style={{ backgroundColor: agent.color }}>
                {agent.name[0]}
              </div>
              <span className="text-sm text-gray-700">{agent.name}</span>
              <div className="ml-auto flex flex-wrap justify-end gap-1.5">
                {issues.map(i => (
                  <span
                    key={i.date}
                    title={i.date}
                    className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${i.kind === 'short' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}
                  >
                    {formatShortDay(new Date(`${i.date}T12:00:00`))}{' '}
                    {i.kind === 'short'
                      ? `${hm(i.clockedHours)} of ${hm(i.expectedHours)}`
                      : i.kind === 'no-clock-out' ? 'no clock-out' : 'no clock-in'}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
