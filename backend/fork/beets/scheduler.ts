// Nightly cleanup scheduling. Default window 03:00-05:00 local time; the user can
// pick a morning time instead. One job at a time (enforced in fork.db too).

export type BeetsSchedule =
  | { kind: "nightlyWindow"; startHour: number; endHour: number } // default 3..5
  | { kind: "morningAt"; hour: number; minute: number }
  | { kind: "off" };

export const DEFAULT_BEETS_SCHEDULE: BeetsSchedule = {
  kind: "nightlyWindow",
  startHour: 3,
  endHour: 5,
};

/** True when `now` falls inside the schedule's run window. */
export function isInRunWindow(schedule: BeetsSchedule, now: Date) {
  const hour = now.getHours();
  switch (schedule.kind) {
    case "nightlyWindow":
      return hour >= schedule.startHour && hour < schedule.endHour;
    case "morningAt":
      return hour === schedule.hour && now.getMinutes() >= schedule.minute;
    case "off":
      return false;
  }
}

// The fork's own scheduler (backend/fork/scheduler.ts, a 10-minute unref'd
// timer started from server.ts) checks isInRunWindow() and runs the nightly
// Beets library sync and approved jobs inside the window. Upstream's
// systemTaskWorker is not used, so no upstream task code changes.
