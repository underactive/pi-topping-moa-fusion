/**
 * MoA progress surfaces.
 *
 * Fan-out, synthesis, implementation and verification render into ONE sticky
 * widget above the editor, under a single key: a full-width agent table
 * carrying elapsed time, turn count, tool-call count, model cost, context
 * usage and a pi-topping style generated-output activity meter per agent.
 * The table is the generated `MoaTable` (`./generated/moa/progress.ts`, drawn
 * through `./moaProgressOpenTui.ts`), in the design language of the other
 * OpenTUI dialogs: a rail panel titled with the plan name, a phase / model band
 * of tab chips with the active phase a solid accent chip, and rows under
 * UPPERCASE `PLAN / SYNTHESIZE / IMPLEMENT / VERIFY` headings. In minimal mode
 * the band is hidden and the active phase's heading becomes the chip.
 *
 * The table stays mounted across the whole run — orchestration hands it to the
 * plan-mode controller on approval, which keeps it alive through in-session
 * implementation and verification.
 *
 * Each row's MONITOR activity meter is tinted with the thinking level that row
 * runs under, using that level's native theme color (`thinkingOff` through
 * `thinkingMax`), and the band shows the same colour as one `■` per row. The
 * level is stored per row — not per model — so identical models in different
 * slots can carry different hues, and every activation (retry, model swap,
 * verifier fallback, resumed handoff) refreshes it. A row whose level is
 * unknown falls back to the neutral `accent`, and idle cells plus settled
 * traces keep their dimming under whichever hue applies.
 *
 * Widgets never take keyboard focus, so the default editor keeps it and pi
 * dispatches f2/f3/f4 through the extension shortcuts registered in index.ts.
 * ESC likewise stays with index.ts's raw terminal-input hook. Nothing here
 * handles input.
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { ThemeSource } from "@underactive/pi-topping-opentui/theme";
import { ActivityMeter, rateToLevel, TokRateTracker } from "@underactive/pi-topping-primitives/activity";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import { formatTokens } from "./agentStatus.ts";
import { formatAgentPreview } from "./agentTranscript.ts";
import { QUADRANT_SPINNER_FRAMES, UI_TICK_MS } from "./chrome.ts";
import { PREVIEW_LINES } from "./generated/moa/progress.ts";
import { renderMoaTable, tableText } from "./moaProgressOpenTui.ts";

const WIDGET_KEY = "mf-plan-moa-status";

/** Visible phase groups, in render order. */
export const MOA_PHASES = ["Plan", "Synthesize", "Implement", "Verify"] as const;
export type MoaPhase = (typeof MOA_PHASES)[number];

/** The model (or, for the fan-out, models) assigned to each phase, for the band. */
export type PhaseModels = Partial<Record<MoaPhase, ModelRef | ModelRef[]>>;

export type ProposerState = "queued" | "working" | "done" | "error" | "cancelling" | "cancelled";

export interface ProposerStatus {
	ref: ModelRef;
	phase: MoaPhase;
	state: ProposerState;
	detail?: string;
	/**
	 * Thinking level the model runs this activation under, tinting the MONITOR
	 * meter. Per row, not per model: the same model can occupy different slots at
	 * different levels. Undefined when the level is unknown (meter falls to accent).
	 */
	thinking?: ThinkingLevel;
	/** Latest reported context size for this agent's most recent turn (usage.totalTokens). */
	contextTokens?: number;
	/** Live one-line description of the agent's most recent tool call. */
	activity?: string;
	/** Recent activity strings (bounded) for simple loop detection. */
	activityHistory?: string[];
	/** Cumulative generated-output tokens, driving the activity meter. */
	outputTokens?: number;
	/** Bumped when exact usage supersedes an estimate, so the meter can reset. */
	outputRevision?: number;
	/** Bounded completed and streaming output shown beneath a working row. */
	transcript?: { messages: Message[]; partial?: Message };
	/** Bumped on every transcript snapshot, including in-place stream updates. */
	transcriptRevision?: number;
	/** Assistant turns completed so far. */
	turns?: number;
	/** Tool calls started so far. */
	toolCalls?: number;
	/** Cumulative model cost in USD from resolveModelCost: reported per-response
	 * costs, or registry rates when none are reported. */
	costUsd?: number;
	startedAt?: number;
	/** Set once the agent settles, freezing its elapsed reading. */
	endedAt?: number;
}

type ContextWindowResolver = (ref: ModelRef) => number | undefined;

/** How many recent activity entries to retain per agent for loop detection. */
const ACTIVITY_WINDOW = 8;

const TABLE_TITLE = "MoA Fusion";
const TRANSCRIPT_MESSAGE_LIMIT = 40;

/** Push an activity onto a bounded history buffer (most-recent-last). */
function pushActivity(history: string[], activity: string): void {
	history.push(activity);
	while (history.length > ACTIVITY_WINDOW) history.shift();
}

/** Working agents animate, render bright, and may carry a tool-activity sub-row. */
function isActive(state: ProposerState): boolean {
	return state === "working" || state === "cancelling";
}

/** One agent line in the fan-out/synthesis/implementation/verification table. */
export interface ProgressRow {
	phase: MoaPhase;
	label: string;
	state: ProposerState;
	statusText: string;
	contextTokens?: number;
	contextWindow?: number;
	activity?: string;
	elapsedMs: number;
	turns: number;
	toolCalls: number;
	costUsd?: number;
	outputTokens: number;
	outputRevision: number;
	transcript?: { messages: Message[]; partial?: Message };
	transcriptRevision: number;
	/** Thinking level of this activation, colouring the MONITOR meter. */
	thinking?: ThinkingLevel;
	/** First row of its phase group; used by the render-only phase heading. */
	firstOfPhase: boolean;
}

/**
 * The slice of pi's `Theme` the table needs: what the OpenTUI runtime resolves its palette from
 * (`colors` and `getColorMode()`, and pi's own escape sequences when present). Structural so
 * tests can supply a small double.
 */
export type ProgressTheme = ThemeSource;

/** What the table component reads from. */
export interface MoaProgressView {
	progressRows(): ProgressRow[];
	/** The table's title. */
	readonly title: string;
	/** Summarized plan name, shown after the title while both fit. */
	readonly planName: string | undefined;
	/** Whether live transcript previews are currently shown beneath active rows. */
	readonly previewVisible: boolean;
	/** Whether the phase/model band is hidden and the active phase's heading is the chip. */
	readonly minimalFanoutHeader: boolean;
	/** Display label for a phase without changing its internal identity. */
	phaseLabel(phase: MoaPhase): string;
	/** Model assigned to each phase, for the band above the table header. */
	phaseModels(): PhaseModels;
	/** The phase currently highlighted in the band; undefined highlights none. */
	activePhase(): MoaPhase | undefined;
	/** Total active run time, excluding periods paused for user input. */
	totalElapsedMs(now?: number): number;
	/** Time the run has spent paused for user input. */
	totalWaitingMs(now?: number): number;
	/** Whether a prompt, picker, overlay or questionnaire is waiting on the user right now. */
	isWaitingForUser(): boolean;
}

export interface MoaProgressCallbacks {
	/**
	 * Close the cancel/observe overlays. Both describe the run this table is
	 * reporting on, so they must not outlive it.
	 */
	closeStacked?: () => void;
	/** Display-only overrides used by sibling fan-out flows. */
	title?: string;
	phaseLabels?: Partial<Record<MoaPhase, string>>;
	fanoutWorkingText?: string;
	/** Hide the phase/model band; the active phase heading becomes the chip. Read once at construction. */
	minimalFanoutHeader?: boolean;
}

interface RowMeter {
	meter: ActivityMeter;
	tracker: TokRateTracker;
	revision: number;
}

/** A post-fan-out workload (synthesizer, implementer, verifier), keyed by phase. */
interface RoleRow {
	ref: ModelRef;
	status: ProposerStatus;
	workingText: string;
}

export class MoaProgressWidget implements MoaProgressView {
	private readonly ctx: ExtensionContext;
	private readonly resolveContextWindow: ContextWindowResolver;
	/** Context window is immutable per model, so a resolved value is cached by ref label across ticks. */
	private readonly contextWindowCache = new Map<string, number | undefined>();
	private readonly callbacks: MoaProgressCallbacks;
	readonly title: string;
	readonly planName: string | undefined;
	readonly minimalFanoutHeader: boolean;

	private statuses: ProposerStatus[] = [];
	private roleRows = new Map<MoaPhase, RoleRow>();
	private models: PhaseModels = {};
	private active: MoaPhase | undefined;
	private tableMounted = false;
	private showPreview = true;
	private requestRender: (() => void) | undefined;
	/** Accumulated active run time before the current active interval. */
	private elapsedActiveMs = 0;
	/** Start of the current active interval; undefined while waiting for user input. */
	private elapsedActiveSince: number | undefined;
	/** Nested pause ownership (table unmount plus an explicit prompt may overlap). */
	private elapsedPauseDepth = 0;
	/** Time spent waiting for the user before the current wait. */
	private waitedMs = 0;
	/** Start of the current wait for the user; undefined while the run is active. */
	private waitingSince: number | undefined;

	constructor(
		ctx: ExtensionContext,
		resolveContextWindow: ContextWindowResolver = () => undefined,
		callbacks: MoaProgressCallbacks = {},
		planName?: string,
	) {
		this.ctx = ctx;
		this.resolveContextWindow = resolveContextWindow;
		this.callbacks = callbacks;
		this.title = callbacks.title ?? TABLE_TITLE;
		this.planName = planName;
		this.minimalFanoutHeader = callbacks.minimalFanoutHeader ?? false;
	}

	private get ui(): ExtensionContext["ui"] {
		return this.ctx.ui;
	}

	get previewVisible(): boolean {
		return this.showPreview;
	}

	togglePreview(): boolean {
		this.showPreview = !this.showPreview;
		this.requestRender?.();
		return this.showPreview;
	}

	private mountTable(): void {
		if (this.tableMounted) return;
		if (this.elapsedActiveSince === undefined && this.elapsedPauseDepth === 0) this.elapsedActiveSince = Date.now();
		else this.resumeElapsed();
		this.tableMounted = true;
		this.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			this.requestRender = () => tui.requestRender();
			return new MoaProgressTableComponent(tui, theme, this);
		});
	}

	private unmount(): void {
		if (this.tableMounted) {
			this.pauseElapsed();
			this.tableMounted = false;
			this.callbacks.closeStacked?.();
		}
		this.requestRender = undefined;
		this.ui.setWidget(WIDGET_KEY, undefined);
	}

	/**
	 * Start the fan-out phase, marking only the slots that fit the process-pool
	 * limit as working. The runner promotes queued slots when they acquire one.
	 * `thinking[i]` tints proposer `i`'s meter; an absent entry falls to accent.
	 */
	startFanout(refs: ModelRef[], thinking: (ThinkingLevel | undefined)[] = [], maxConcurrency = refs.length): void {
		const startedAt = Date.now();
		this.elapsedActiveMs = 0;
		this.elapsedActiveSince = startedAt;
		this.elapsedPauseDepth = 0;
		this.waitedMs = 0;
		this.waitingSince = undefined;
		const activeCount = Number.isFinite(maxConcurrency) ? Math.max(1, Math.floor(maxConcurrency)) : refs.length;
		this.statuses = refs.map((ref, index) => ({
			ref,
			phase: "Plan" as const,
			state: index < activeCount ? "working" as const : "queued" as const,
			startedAt: index < activeCount ? startedAt : undefined,
			thinking: thinking[index],
		}));
		this.active = "Plan";
		this.mountTable();
	}

	/** Assign the model shown in the phase/model band for each phase. */
	setPhaseModels(models: PhaseModels): void {
		this.models = models;
	}

	phaseModels(): PhaseModels {
		return this.models;
	}

	/** Mark which phase is highlighted in the band. Undefined highlights none. */
	setActivePhase(phase: MoaPhase | undefined): void {
		this.active = phase;
	}

	activePhase(): MoaPhase | undefined {
		return this.active;
	}

	/** True while the run clock is paused: a prompt, picker, overlay or questionnaire waits on the user, or a prompt took the table down. */
	isWaitingForUser(): boolean {
		return this.elapsedPauseDepth > 0;
	}

	/** Pause the run clock while a prompt, picker, or questionnaire waits on the user. */
	pauseElapsed(now = Date.now()): void {
		this.elapsedPauseDepth++;
		if (this.elapsedPauseDepth !== 1) return;
		this.waitingSince = now;
		if (this.elapsedActiveSince === undefined) return;
		this.elapsedActiveMs += Math.max(0, now - this.elapsedActiveSince);
		this.elapsedActiveSince = undefined;
	}

	/** Resume one pause owner; the clock restarts after the outermost wait ends. */
	resumeElapsed(now = Date.now()): void {
		if (this.elapsedPauseDepth === 0) return;
		this.elapsedPauseDepth--;
		if (this.elapsedPauseDepth !== 0) return;
		if (this.waitingSince !== undefined) this.waitedMs += Math.max(0, now - this.waitingSince);
		this.waitingSince = undefined;
		this.elapsedActiveSince = now;
	}

	/** Run one user interaction without charging its wall time to the run total. */
	async whileWaitingForUser<T>(task: () => Promise<T>): Promise<T> {
		this.pauseElapsed();
		try {
			return await task();
		} finally {
			this.resumeElapsed();
		}
	}

	totalElapsedMs(now = Date.now()): number {
		return this.elapsedActiveMs + (this.elapsedActiveSince === undefined ? 0 : Math.max(0, now - this.elapsedActiveSince));
	}

	totalWaitingMs(now = Date.now()): number {
		return this.waitedMs + (this.waitingSince === undefined ? 0 : Math.max(0, now - this.waitingSince));
	}

	phaseLabel(phase: MoaPhase): string {
		return this.callbacks.phaseLabels?.[phase] ?? phase;
	}

	/** Register a not-yet-started role row so its phase heading renders from the start. */
	queueRoleRow(phase: MoaPhase, ref: ModelRef, thinking?: ThinkingLevel): void {
		this.roleRows.set(phase, { ref, status: { ref, phase, state: "queued", thinking }, workingText: "" });
	}

	/** Update one proposer's status (by index, matching the order passed to startFanout). */
	update(index: number, state: ProposerState, detail?: string): void {
		const s = this.statuses[index];
		if (!s) return;
		const wasSettled = s.state === "done" || s.state === "error" || s.state === "cancelled";
		s.state = state;
		s.detail = detail;
		// A settled proposer entering a queued retry/round must clear its preview
		// before it can be promoted to working, so it never shows stale output.
		if ((state === "working" || state === "queued") && wasSettled) {
			s.transcript = undefined;
			s.transcriptRevision = (s.transcriptRevision ?? 0) + 1;
		}
		if (!isActive(state)) s.endedAt ??= Date.now();
		else {
			s.startedAt ??= Date.now();
			s.endedAt = undefined;
		}
	}

	/** Update one proposer's live context, turn, tool-call, and cost readings (by index). */
	updateUsage(index: number, contextTokens: number | undefined, turns: number, toolCalls = 0, costUsd?: number): void {
		const s = this.statuses[index];
		if (!s) return;
		s.contextTokens = contextTokens;
		s.turns = turns;
		s.toolCalls = toolCalls;
		s.costUsd = costUsd;
	}

	/** Update one proposer's live tool-activity line (by index). */
	updateActivity(index: number, activity: string): void {
		const s = this.statuses[index];
		if (!s || !activity) return;
		s.activity = activity;
		s.activityHistory = s.activityHistory ?? [];
		pushActivity(s.activityHistory, activity);
	}

	/** Update one proposer's generated-output reading (by index). */
	updateOutput(index: number, tokens: number, revision: number): void {
		const s = this.statuses[index];
		if (!s) return;
		s.outputTokens = tokens;
		s.outputRevision = revision;
	}

	/** Update one proposer's bounded completed and streaming transcript snapshot. */
	updateTranscript(index: number, messages: Message[], partial?: Message): void {
		const s = this.statuses[index];
		if (!s) return;
		s.transcript = { messages: messages.slice(-TRANSCRIPT_MESSAGE_LIMIT), partial };
		s.transcriptRevision = (s.transcriptRevision ?? 0) + 1;
	}

	/**
	 * Point a settled proposer row at a replacement model and clear every reading
	 * from the abandoned attempt, so the row reads as freshly queued. The elapsed
	 * clock is left unstamped: `update(index, "working")` starts it when the slot
	 * actually runs. Remounts the table, which the replacement prompt stopped —
	 * `update()` alone clears only the transcript, leaving stale turns/tools/cost/
	 * context behind, and `stopWidget()` (needed so the select/picker are not
	 * fighting the sticky widget) unmounts it, so only `mountTable()` remounts.
	 */
	replaceProposerModel(index: number, ref: ModelRef, thinking?: ThinkingLevel): void {
		const s = this.statuses[index];
		if (!s) return;
		s.ref = ref;
		s.phase = "Plan";
		s.thinking = thinking;
		s.state = "queued";
		s.detail = undefined;
		// Clear every reading from the abandoned attempt, matching the wasSettled
		// branch of update(): the row must read as freshly queued, and the
		// transcriptRevision bump invalidates the preview cache.
		s.contextTokens = undefined;
		s.activity = undefined;
		s.activityHistory = [];
		s.outputTokens = undefined;
		s.outputRevision = undefined;
		s.turns = undefined;
		s.toolCalls = undefined;
		s.costUsd = undefined;
		s.transcript = undefined;
		s.startedAt = undefined;
		s.endedAt = undefined;
		s.transcriptRevision = (s.transcriptRevision ?? 0) + 1;
		this.mountTable();
	}

	/** Re-show the table after a prompt stopped it, without changing any row. Idempotent. */
	resumeTable(): void {
		this.mountTable();
	}

	/**
	 * Move a role row into `working`, starting (or keeping) its elapsed clock.
	 * Each activation replaces the row's thinking level (with `undefined` when the
	 * caller cannot supply one), so a stale hue never outlives a model/level swap.
	 */
	private setRoleWorking(phase: MoaPhase, ref: ModelRef, workingText: string, thinking?: ThinkingLevel): void {
		const existing = this.roleRows.get(phase);
		const status: ProposerStatus = existing?.status ?? { ref, phase, state: "queued", activityHistory: [] };
		const wasWorking = status.state === "working";
		const wasSettled = status.state === "done" || status.state === "error" || status.state === "cancelled";
		status.ref = ref;
		status.phase = phase;
		status.state = "working";
		status.detail = undefined;
		status.thinking = thinking;
		if (wasSettled) {
			status.startedAt = Date.now();
			status.contextTokens = undefined;
			status.activity = undefined;
			status.activityHistory = [];
			status.outputTokens = undefined;
			status.outputRevision = undefined;
			status.turns = undefined;
			status.toolCalls = undefined;
			status.costUsd = undefined;
			status.transcript = undefined;
			status.transcriptRevision = (status.transcriptRevision ?? 0) + 1;
		} else {
			status.startedAt ??= Date.now();
		}
		status.endedAt = undefined;
		this.roleRows.set(phase, { ref, status, workingText });
	}

	/**
	 * Switch to the synthesis phase, appending the synthesizer row below the
	 * (now frozen) proposer rows. Reuses the table when it is still up;
	 * remounts when a user prompt or conflict review stopped it in between.
	 */
	switchToSynthesizing(synthesizerRef: ModelRef, status: string, thinking?: ThinkingLevel): void {
		this.setRoleWorking("Synthesize", synthesizerRef, status, thinking);
		this.active = "Synthesize";
		this.mountTable();
	}

	/** Activate the in-session implementer row. */
	switchToImplementing(implementerRef: ModelRef, status: string, thinking?: ThinkingLevel): void {
		this.setRoleWorking("Implement", implementerRef, status, thinking);
		this.active = "Implement";
		this.mountTable();
	}

	/** Activate the verifier row. */
	switchToVerifying(verifierRef: ModelRef, status: string, thinking?: ThinkingLevel): void {
		this.setRoleWorking("Verify", verifierRef, status, thinking);
		this.active = "Verify";
		this.mountTable();
	}

	/** Settle a role row, freezing its elapsed reading. */
	settleRoleRow(phase: MoaPhase, state: "done" | "error" | "cancelled", status?: string): void {
		const existing = this.roleRows.get(phase);
		if (!existing) return;
		const s = existing.status;
		s.state = state;
		s.detail = status;
		s.activity = undefined;
		s.endedAt ??= Date.now();
	}

	/** Update a role row's live context, turn, tool-call, and cost readings. */
	updateRoleUsage(phase: MoaPhase, contextTokens: number | undefined, turns: number, toolCalls = 0, costUsd?: number): void {
		const s = this.roleRows.get(phase)?.status;
		if (!s) return;
		s.contextTokens = contextTokens;
		s.turns = turns;
		s.toolCalls = toolCalls;
		s.costUsd = costUsd;
	}

	/** Update a role row's live tool-activity line. */
	updateRoleActivity(phase: MoaPhase, activity: string): void {
		const s = this.roleRows.get(phase)?.status;
		if (!s || !activity) return;
		s.activity = activity;
		s.activityHistory = s.activityHistory ?? [];
		pushActivity(s.activityHistory, activity);
	}

	/** Update a role row's generated-output reading. */
	updateRoleOutput(phase: MoaPhase, tokens: number, revision: number): void {
		const s = this.roleRows.get(phase)?.status;
		if (!s) return;
		s.outputTokens = tokens;
		s.outputRevision = revision;
	}

	/** Update a role row's bounded completed and streaming transcript snapshot. */
	updateRoleTranscript(phase: MoaPhase, messages: Message[], partial?: Message): void {
		const s = this.roleRows.get(phase)?.status;
		if (!s) return;
		s.transcript = { messages: messages.slice(-TRANSCRIPT_MESSAGE_LIMIT), partial };
		s.transcriptRevision = (s.transcriptRevision ?? 0) + 1;
	}

	/** Tear down the progress surface. Safe to call multiple times. */
	stopWidget(): void {
		this.unmount();
	}

	/** Live status snapshot for one proposer row (read by the cancel overlay). */
	getStatus(index: number): ProposerStatus | undefined {
		return this.statuses[index];
	}

	/** Live status snapshot for a role row (read by the cancel overlay). */
	getRoleStatus(phase: MoaPhase): { ref: ModelRef | undefined; contextTokens: number | undefined; activity: string | undefined; activityHistory: string[] } {
		const entry = this.roleRows.get(phase);
		return {
			ref: entry?.ref,
			contextTokens: entry?.status.contextTokens,
			activity: entry?.status.activity,
			activityHistory: entry?.status.activityHistory ?? [],
		};
	}

	/** Table rows: every proposer, plus role rows in phase order. */
	progressRows(): ProgressRow[] {
		const now = Date.now();
		const ordered: { phase: MoaPhase; status: ProposerStatus; workingText: string }[] = [
			...this.statuses.map((status) => ({
				phase: "Plan" as MoaPhase,
				status,
				workingText: this.callbacks.fanoutWorkingText ?? "exploring & planning",
			})),
			...[...this.roleRows.entries()].map(([phase, role]) => ({ phase, status: role.status, workingText: role.workingText })),
		].sort((a, b) => MOA_PHASES.indexOf(a.phase) - MOA_PHASES.indexOf(b.phase));
		return ordered.map((entry, index) =>
			this.toRow(entry.status, entry.phase, entry.workingText, now, ordered[index - 1]?.phase !== entry.phase),
		);
	}

	private cachedContextWindow(ref: ModelRef): number | undefined {
		const key = modelRefLabel(ref);
		if (this.contextWindowCache.has(key)) return this.contextWindowCache.get(key);
		const value = this.resolveContextWindow(ref);
		this.contextWindowCache.set(key, value);
		return value;
	}

	private toRow(s: ProposerStatus, phase: MoaPhase, workingText: string, now: number, firstOfPhase: boolean): ProgressRow {
		const statusText =
			s.state === "working" ? (s.detail ?? workingText)
			: s.state === "cancelling" ? "cancelling"
			: s.state === "cancelled" ? "cancelled"
			: s.state === "error" ? s.detail ?? "error"
			: s.state === "queued" ? "queued"
			: `done (${formatTokens(s.outputTokens ?? 0)} tokens)`;
		return {
			phase,
			label: modelRefLabel(s.ref),
			state: s.state,
			statusText,
			contextTokens: s.contextTokens,
			contextWindow: this.cachedContextWindow(s.ref),
			activity: s.activity,
			elapsedMs: s.startedAt === undefined ? 0 : (s.endedAt ?? now) - s.startedAt,
			turns: s.turns ?? 0,
			toolCalls: s.toolCalls ?? 0,
			costUsd: s.costUsd,
			outputTokens: s.outputTokens ?? 0,
			outputRevision: s.outputRevision ?? 0,
			transcript: s.transcript,
			transcriptRevision: s.transcriptRevision ?? 0,
			thinking: s.thinking,
			firstOfPhase,
		};
	}
}

/**
 * The docked table. The drawing is the generated `MoaTable` (`./moaProgressOpenTui.ts`); this
 * component owns what the drawing cannot: the one ticker that animates the spinners, samples
 * every working row's output rate into its activity meter and repaints, the settled traces,
 * the formatted transcript previews (cached per row until the transcript or the width changes),
 * and the terminal height the row budget is taken from.
 */
export class MoaProgressTableComponent implements Component {
	private readonly tui: TUI;
	private readonly theme: ProgressTheme;
	private readonly view: MoaProgressView;
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly meters: RowMeter[] = [];
	private readonly previewCache = new Map<number, { revision: number; width: number; lines: string[] }>();
	private spinFrame = 0;

	constructor(tui: TUI, theme: ProgressTheme, view: MoaProgressView) {
		this.tui = tui;
		this.theme = theme;
		this.view = view;
		// One timer drives spinner animation, meter sampling and repaint, so the
		// meter's 100ms cadence matches pi-topping's.
		this.timer = setInterval(() => {
			this.spinFrame = (this.spinFrame + 1) % QUADRANT_SPINNER_FRAMES.length;
			this.sampleMeters(Date.now());
			this.tui.requestRender();
		}, UI_TICK_MS);
	}

	private sampleMeters(now: number): void {
		const rows = this.view.progressRows();
		this.meters.length = rows.length;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			let entry = this.meters[i];
			if (!entry) {
				entry = { meter: new ActivityMeter({ direction: "rtl" }), tracker: new TokRateTracker(), revision: row.outputRevision };
				this.meters[i] = entry;
			}
			if (entry.revision !== row.outputRevision) {
				entry.revision = row.outputRevision;
				entry.tracker.reset();
			}
			// Settled agents keep their final trace instead of decaying to idle.
			if (!isActive(row.state)) continue;
			entry.meter.push(rateToLevel(entry.tracker.sample(row.outputTokens, now)));
		}
	}

	/** Terminal rows the table's row budget is taken from; undefined when pi reports none, which leaves it unbudgeted. */
	private terminalRows(): number | undefined {
		const rows = this.tui?.terminal?.rows ?? 0;
		return rows > 0 ? rows : undefined;
	}

	render(width: number): string[] {
		try {
			return renderMoaTable({
				view: this.view,
				width,
				height: this.terminalRows(),
				spin: this.spinFrame,
				meterLevels: (index) => this.meters[index]?.meter.levels(),
				preview: (index, row, previewWidth) => this.previewLines(index, row, previewWidth),
				theme: this.theme,
			});
		} catch (error) {
			// The table is up for the whole run and redrawn every tick: a frame that cannot be
			// drawn says so in one line instead of taking pi's render loop, and the run, with it.
			const reason = tableText(error instanceof Error ? error.message : String(error));
			return [truncateToWidth(`${tableText(this.view.title)}: the progress table could not be drawn (${reason})`, Math.max(1, width), "…")];
		}
	}

	private previewLines(index: number, row: ProgressRow, width: number): string[] {
		const cached = this.previewCache.get(index);
		if (cached && cached.revision === row.transcriptRevision && cached.width === width) return cached.lines;
		const transcript = row.transcript;
		const lines = transcript ? formatAgentPreview(transcript.messages, transcript.partial, width, PREVIEW_LINES) : [];
		this.previewCache.set(index, { revision: row.transcriptRevision, width, lines });
		return lines;
	}

	invalidate(): void {}

	dispose(): void {
		clearInterval(this.timer);
		this.previewCache.clear();
	}
}
