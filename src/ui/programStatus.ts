import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal, TUI } from "@earendil-works/pi-tui";

/** Stable status identity shared with pi's own terminal reports. */
export const PROGRAM_STATUS_APP = "pi";

/** Refresh owned statuses periodically in case pi silently reported a resting state. */
export const PROGRAM_STATUS_REFRESH_MS = 1_000;

/** Delay the finished report briefly so MoA handoffs do not flash as complete. */
export const PROGRAM_STATUS_RESTING_GRACE_MS = 1_000;

/** Re-assert MoA status after pi reports from its event handlers. */
export const PI_REPORT_SETTLE_MS = 500;

/**
 * The one "blocked on the user" record MoA reports. Both writers use it: the
 * bridge (via `deriveMoaProgramStatus`) and pi itself, through the `blocked`
 * option of `ctx.ui.custom()` (pi 1.5.1+). They produce the same record on
 * purpose, so a wait both of them cover cannot flip between two messages. Hosts
 * that predate the option ignore it and the bridge alone reports, as before.
 */
export const BLOCKED_ON_USER = {
	kind: "question",
	message: "MoA Fusion is waiting for you",
} as const satisfies Pick<ProgramStatus, "kind" | "message">;

/** Temporary widget used to capture pi's terminal status sink. */
export const PROBE_WIDGET_KEY = "mf-plan-program-status-probe";

type ProgramStatusSink = Pick<Terminal, "setProgramStatus">;
type ProgramStatusUI = Pick<ExtensionContext["ui"], "setWidget">;

/**
 * Borrow pi's negotiated terminal writer through a synchronously-created widget.
 * pi passes its TUI only to widget factories and invokes them synchronously; the
 * probe is removed before any render can happen.
 */
export function captureProgramStatusSink(ui: ProgramStatusUI): ProgramStatusSink | undefined {
	if (typeof ui.setWidget !== "function") return undefined;

	let terminal: TUI["terminal"] | undefined;
	try {
		try {
			ui.setWidget(PROBE_WIDGET_KEY, (tui) => {
				if (typeof tui.terminal?.setProgramStatus === "function") terminal = tui.terminal;
				return { render: () => [], invalidate: () => {} };
			});
		} catch {
			// Hosts that cannot create this temporary widget leave the bridge inert.
		}
	} finally {
		try {
			ui.setWidget(PROBE_WIDGET_KEY, undefined);
		} catch {
			// Removing an unsupported probe must not affect the session.
		}
	}

	return terminal ? { setProgramStatus: (status) => terminal?.setProgramStatus(status) } : undefined;
}

export interface MoaActivity {
	piRunActive: boolean;
	inFlight: boolean;
	engaged: boolean;
	/** A questionnaire or plan review is waiting for the user, even inside a pi turn. */
	awaitingUser?: boolean;
	widget?: { waiting: boolean; phase?: string };
	title?: string;
}

export type MoaProgramStatus =
	| { owner: "pi" }
	| { owner: "moa"; status: ProgramStatus }
	| { owner: "yield" }
	| { owner: "none" };

/** Resolve which reporter owns the terminal status for the current MoA state. */
export function deriveMoaProgramStatus(activity: MoaActivity): MoaProgramStatus {
	if (activity.awaitingUser) {
		return { owner: "moa", status: { state: "blocked", ...BLOCKED_ON_USER } };
	}
	if (activity.piRunActive) return { owner: "pi" };
	if (activity.inFlight) {
		return {
			owner: "moa",
			status: { state: "working", message: workingMessage(activity.widget?.phase, activity.title) },
		};
	}
	if (!activity.engaged) return { owner: "none" };
	// Without a widget, leave dialogs to pi's reporter rather than masking them.
	if (!activity.widget) return { owner: "yield" };
	if (activity.widget.waiting) {
		return { owner: "moa", status: { state: "blocked", ...BLOCKED_ON_USER } };
	}
	return {
		owner: "moa",
		status: { state: "working", message: workingMessage(activity.widget.phase, activity.title) },
	};
}

function workingMessage(phase: string | undefined, title: string | undefined): string {
	if (phase) return `MoA Fusion · ${phase}`;
	return title || "MoA Fusion";
}

export interface ProgramStatusBridgeOptions {
	refreshMs?: number;
	restingGraceMs?: number;
	piReportSettleMs?: number;
}

/** Keeps MoA's out-of-turn work visible without competing with pi's own reporter. */
export class ProgramStatusBridge {
	private readonly refreshMs: number;
	private readonly restingGraceMs: number;
	private readonly piReportSettleMs: number;
	private sink: ProgramStatusSink | undefined;
	private lastKey: string | undefined;
	private lastStatus: ProgramStatus | undefined;
	private lastWriteAt: number | undefined;
	private owned = false;
	private restingSince: number | undefined;
	private piReportedAt: number | undefined;

	constructor(options: ProgramStatusBridgeOptions = {}) {
		this.refreshMs = options.refreshMs ?? PROGRAM_STATUS_REFRESH_MS;
		this.restingGraceMs = options.restingGraceMs ?? PROGRAM_STATUS_RESTING_GRACE_MS;
		this.piReportSettleMs = options.piReportSettleMs ?? PI_REPORT_SETTLE_MS;
	}

	attach(sink: ProgramStatusSink | undefined): void {
		this.sink = sink;
	}

	detach(): void {
		this.sink = undefined;
		this.reset();
	}

	/** Forget MoA ownership without writing; pi clears status when its terminal stops. */
	reset(): void {
		this.lastKey = undefined;
		this.lastStatus = undefined;
		this.lastWriteAt = undefined;
		this.owned = false;
		this.restingSince = undefined;
		this.piReportedAt = undefined;
	}

	notePiReport(now = Date.now()): void {
		this.lastKey = undefined;
		this.lastStatus = undefined;
		this.piReportedAt = now;
	}

	sync(desired: MoaProgramStatus, restingMessage?: string, now = Date.now()): void {
		if (!this.sink) return;

		if (desired.owner === "pi") {
			// Clear a MoA Blocked report now rather than waiting for pi's next message/settle report.
			const restoreWorking = this.owned && this.lastStatus?.state === "blocked";
			this.owned = false;
			this.restingSince = undefined;
			this.lastKey = undefined;
			if (restoreWorking) {
				const status: ProgramStatus = { state: "working", app: PROGRAM_STATUS_APP };
				this.write(status, JSON.stringify(status), now);
			}
			return;
		}
		if (desired.owner === "yield") {
			this.restingSince = undefined;
			return;
		}
		if (desired.owner === "moa") {
			this.restingSince = undefined;
			const status: ProgramStatus = { ...desired.status, app: PROGRAM_STATUS_APP };
			const key = JSON.stringify(status);
			const piRecentlyReported = this.piReportedAt !== undefined
				&& now - this.piReportedAt < this.piReportSettleMs;
			const recentlyWritten = this.lastKey === key
				&& this.lastWriteAt !== undefined
				&& now - this.lastWriteAt < this.refreshMs;
			this.owned = true;
			if (recentlyWritten && !piRecentlyReported) return;
			this.write(status, key, now);
			return;
		}

		if (!this.owned) return;
		this.restingSince ??= now;
		if (now - this.restingSince < this.restingGraceMs) return;
		const status: ProgramStatus = {
			state: "done",
			app: PROGRAM_STATUS_APP,
			...(restingMessage ? { message: restingMessage } : {}),
		};
		this.write(status, JSON.stringify(status), now);
		this.owned = false;
		this.restingSince = undefined;
	}

	private write(status: ProgramStatus, key: string, now: number): void {
		try {
			this.sink?.setProgramStatus(status);
			this.lastKey = key;
			this.lastStatus = status;
			this.lastWriteAt = now;
		} catch {
			// A stale or unsupported terminal writer must not interrupt MoA work.
		}
	}
}
