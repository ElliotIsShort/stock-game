/** Demo stand-in for `firebase-functions/v2/scheduler`. Schedules don't run in the demo. */
export function onSchedule(_opts: unknown, handler: (event: unknown) => unknown) {
  return Object.assign(() => handler({ scheduleTime: new Date().toISOString() }), { __demoSchedule: true });
}
