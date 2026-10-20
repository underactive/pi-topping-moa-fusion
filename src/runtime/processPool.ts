import {
	createProcessTracker,
	escalateKill,
	mapWithConcurrencyLimit,
} from "@underactive/pi-topping-primitives/process";

export { escalateKill, mapWithConcurrencyLimit };

/** This extension's spawned processes, so /reload kills only what moa-fusion started. */
export const trackedProcesses = createProcessTracker();

/**
 * Kill every tracked process. Safe to call multiple times. The snapshot-then-clear ordering
 * (the delayed SIGKILL pass still reaches the processes that were just signalled) lives in the
 * package's tracker.
 */
export function cleanupTrackedProcesses(termTimeoutMs = 5000): void {
	trackedProcesses.cleanup(termTimeoutMs);
}
