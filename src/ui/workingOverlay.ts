/**
 * Working overlay — a small "please wait" card for blocking, non-agent work
 * that has nowhere else to draw while it runs (e.g. summarizing a plan
 * prompt into a name between the prompt editor closing and the next picker
 * mounting). This is not the cancel-run surface: there is no agent table
 * and no subagents to cancel. The generated `WorkingOverlay` dialog draws it
 * in the shared dialog style. Enter or Esc (the user's `tui.select.confirm`
 * and `tui.select.cancel` keys, which the key row names) abandons the wait
 * rather than the flow that is waiting on it — the calling flow owns the
 * overlay's lifetime through a session bridge, mirroring
 * `CancelSession.closeOverlay`.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { setTimeout as sleep } from "node:timers/promises";
import { openWorkingOverlayDialog, type WorkingDialogProps, type WorkingDialogSession } from "./moa-dialogs.ts";

/** Grace before mounting: work that settles inside this never flashes a card. */
const SHOW_DELAY_MS = 200;
/** Once shown, stay up at least this long so the card is readable, not a blink. */
const MIN_VISIBLE_MS = 500;

export interface WorkingOverlayOptions<T> extends WorkingDialogProps {
	/** Value to resolve with when the user skips the wait. */
	skip: () => T;
}

/** Bridge an outside owner uses to close an overlay it does not render. Mirrors `CancelSession.closeOverlay`. */
export type WorkingOverlaySession = WorkingDialogSession;

/** Ask a (possibly not-yet-mounted) overlay to close. Safe to call before `showWorkingOverlay`'s factory has run. */
export function requestWorkingOverlayClose(session: WorkingOverlaySession): void {
	session.closeRequested = true;
	session.closeOverlay?.();
}

interface WorkingOverlayRenderOptions extends WorkingDialogProps {
	onSkip: () => void;
}

/** Show the working overlay. Resolves when closed. Outside TUI mode there is no overlay surface. */
export async function showWorkingOverlay(
	ctx: ExtensionContext,
	options: WorkingOverlayRenderOptions,
	session: WorkingOverlaySession,
): Promise<void> {
	if (ctx.mode !== "tui") return;
	const { onSkip, ...props } = options;
	await openWorkingOverlayDialog(ctx, props, session, onSkip);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function unwrap<T>(settled: Settled<T>): T {
	if (settled.ok) return settled.value;
	throw settled.error;
}

/**
 * Run `task` behind the working overlay. The overlay only mounts if `task`
 * is still pending after `SHOW_DELAY_MS`, and once mounted stays up at
 * least `MIN_VISIBLE_MS` so it never reads as a flicker. There is no
 * automatic cutoff: a task that never settles keeps the card up until the
 * user skips — deliberate, not an oversight, since the skip button is what
 * turns that into a user choice rather than a hang.
 */
export async function withWorkingOverlay<T>(
	ctx: ExtensionContext,
	options: WorkingOverlayOptions<T>,
	task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const work = task(controller.signal);
	// No terminal surface: the caller still waits, but there is nothing to draw on.
	if (ctx.mode !== "tui") return work;

	// Reflect instead of letting `work` reject on its own timeline: it is raced
	// against the grace timer and abandoned outright when the user skips, and an
	// abandoned rejecting promise would otherwise surface as an unhandled rejection.
	let pending = true;
	const settled: Promise<Settled<T>> = work.then(
		(value): Settled<T> => ({ ok: true, value }),
		(error): Settled<T> => ({ ok: false, error }),
	);
	void settled.then(() => {
		pending = false;
	});

	await Promise.race([settled, sleep(SHOW_DELAY_MS)]);
	if (!pending) return unwrap(await settled);

	const session: WorkingOverlaySession = {};
	const shownAt = Date.now();
	let skipped: { value: T } | undefined;
	void settled.then(async () => {
		if (skipped) return;
		await sleep(Math.max(0, MIN_VISIBLE_MS - (Date.now() - shownAt)));
		requestWorkingOverlayClose(session);
	});

	const { skip, ...props } = options;
	try {
		await showWorkingOverlay(
			ctx,
			{
				...props,
				// Skipping aborts what it can, then leaves the rest behind. The flow
				// must move on even when a provider ignores the abort signal.
				onSkip: () => {
					skipped = { value: skip() };
					controller.abort();
				},
			},
			session,
		);
	} catch {
		// A stale ctx (e.g. after /reload) must not break the flow that is waiting.
	}

	if (skipped) return skipped.value;
	return unwrap(await settled);
}

/** Copy for the plan/opinion/debate/spec naming wait. No trailing ellipses — see CHANGELOG 0.2.0. */
export function planNamingOverlay(subject: "plan" | "opinion" | "debate" | "spec", skip: () => string): WorkingOverlayOptions<string> {
	return {
		title: `Naming the ${subject}`,
		detail: `summarizing your prompt into a short ${subject} name`,
		note: "Skipping uses a name made from your prompt.",
		skipLabel: "Skip naming",
		skip,
	};
}
