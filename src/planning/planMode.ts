import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { Key } from "@earendil-works/pi-tui";
import type {
	AgentBeforeSettleEvent,
	AgentSettledEvent,
	AgentStartEvent,
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	MessageEndEvent,
	MessageStartEvent,
	MessageUpdateEvent,
	SessionBoundaryDraft,
	ThemeColor,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { OutputTokenAccount } from "@underactive/pi-topping-primitives/activity";
import { formatToolActivity } from "@underactive/pi-topping-primitives/activity-tui";

import { installShippedAgents } from "../agents/authoritative.ts";
import { summarizePlanPromptName } from "../config/planName.ts";
import { loadMoaConfig } from "../config/settings.ts";
import {
	type ImplementationHandoff,
	implementationTurnFailed,
	runImplementationRetryFlow,
	validateImplementationHandoff,
} from "../moa/implementationRetry.ts";
import { runImplementationVerification } from "../moa/verification.ts";
import { applyImplementingSelection, resolveContextWindow, resolveModelCost } from "../moa/modelRuntime.ts";
import { validateMfPlanInfo, type MfPlanInfo } from "../moa/planInfo.ts";
import type { MoaRunHost } from "../moa/runContext.ts";
import { PartialAssistantAssembler } from "../runtime/activityTracking.ts";
import type { CancelSession } from "../runtime/cancelRun.ts";
import { cleanupTrackedProcesses } from "../runtime/processPool.ts";
import type { UsageStats } from "../runtime/results.ts";
import { READ_ONLY_SUBAGENT_ENV } from "../runtime/runner.ts";
import type { ModelRef, ThinkingLevel } from "../shared/modelRefs.ts";
import { matchesFunctionKeyPress } from "../shared/functionKeys.ts";
import { showCancelOverlay } from "../ui/cancelOverlay.ts";
import { UI_TICK_MS } from "../ui/chrome.ts";
import { MoaProgressWidget } from "../ui/moaProgressWidget.ts";
import { showObserveOverlay, type ObserveSession } from "../ui/observeOverlay.ts";
import { ProgramStatusBridge, captureProgramStatusSink, deriveMoaProgramStatus, type MoaProgramStatus } from "../ui/programStatus.ts";
import { planNamingOverlay, withWorkingOverlay } from "../ui/workingOverlay.ts";
import { ASK_USER_QUESTION_TOOL_NAME, createAskUserQuestionTracker, isAskUserQuestionInstalled } from "./askUserQuestion.ts";
import {
	buildVerificationPendingMessage,
	collectOmissionDrafts,
	isPlanInstructionEntry,
	isPlanModeInstructionText,
	isVerificationPendingEntry,
	type ScannedEntry,
} from "./contextEdits.ts";
import { buildPlanModeExitInstructions, buildPlanModeInstructions, buildPlanModeReentryInstructions } from "./instructions.ts";
import { latestPlanModeStateEntry, PlanModeStatePersistence, validateToolLoadoutSnapshot } from "./modeState.ts";
import { getPlan, getPlanSlug, isValidPlanSlug, resetPlanSlug, saveRepoPlanFile, setPlanSlug, slugifyPlanName } from "./planFile.ts";
import { PLAN_EXIT_CONTEXT_TYPE, PLAN_MODE_CONTEXT_TYPE, PLAN_MODE_CUSTOM_TOOLS, PLAN_MODE_READ_ONLY_TOOLS, PLAN_ONLY_REGISTERED_TOOLS, VERIFICATION_PENDING_CONTEXT_TYPE } from "./tools/shared.ts";

/** Trailing chars of the implementer report kept for the verifier's evidence. */
const IMPLEMENTATION_REPORT_MAX_CHARS = 8000;
const IMPLEMENTATION_TRANSCRIPT_MESSAGE_LIMIT = 40;

type MoaFooterState = "working" | "waiting" | "error";
const FOOTER_STATUS_KEY = "mf-plan";
const FOOTER_DOT = "●";
const FOOTER_DOT_COLOR: Record<MoaFooterState, ThemeColor> = {
	working: "success",
	waiting: "warning",
	error: "error",
};

/** Clamp unknown usage fields to non-negative numbers, mirroring the wire-runner accounting. */
function nonnegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The subset of an in-process assistant message's usage the telemetry accumulator reads. */
interface AssistantUsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cacheWrite1h?: number;
	totalTokens?: number;
	cost?: { total?: number };
}

/** Flatten an assistant message's content (string or text parts) to plain text. */
function extractAssistantText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((part): part is { type?: string; text?: string } => !!part && typeof part === "object")
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join("\n");
	}
	return "";
}

// Existing tests and stale post-reload contexts may not expose getBranch;
// boundary handlers should become inert rather than throw in that case.
function readBranchEntries(ctx: ExtensionContext): readonly ScannedEntry[] {
	try {
		const manager = ctx.sessionManager as { getBranch?: () => readonly ScannedEntry[] };
		return typeof manager.getBranch === "function" ? manager.getBranch() : [];
	} catch {
		return [];
	}
}

export function createPlanModeController(pi: ExtensionAPI, options: { programStatus?: ProgramStatusBridge } = {}) {
	const programStatus = options.programStatus ?? new ProgramStatusBridge();
	let planModeEnabled = false;
	let toolsBeforePlanMode: string[] | undefined;
	let needsExitReminder = false;
	let planSlug: string | undefined;
	let planRepoSlug: string | undefined;
	let lastReentryState = false;
	let activeCancelSession: CancelSession | undefined;
	let activeObserveSession: ObserveSession | undefined;
	let unsubscribeLivePreviewInput: (() => void) | undefined;
	let activeRunMoaInfo: MfPlanInfo | undefined;
	let implementationHandoff: ImplementationHandoff | undefined;
	let implementationPending = false;
	let verificationInFlight = false;
	let implementationRetryInFlight = false;
	let workHolds = 0;
	let workHoldGeneration = 0;
	let userWaits = 0;
	let userWaitGeneration = 0;
	const omittedEntryIds = new Set<string>();
	let lastImplementationStopReason: string | undefined;
	// The implementer's final assistant text, captured while pending so the
	// verifier can be handed the implementer's own (untrusted) report. Capped to
	// the trailing slice so a very long turn never bloats state.
	let lastImplementationReport: string | undefined;
	// The one MoA progress table, adopted from orchestration on approval and kept
	// alive across in-session implementation and verification.
	let activeProgressWidget: MoaProgressWidget | undefined;
	// Latched unrecoverable error: red until the user starts new work. Only set
	// by flows that stop with nothing left to try (see noteRunError call sites).
	let footerError: string | undefined;
	let lastFooterCtx: ExtensionContext | undefined;
	let lastRenderedFooter: string | undefined;
	let footerTimer: ReturnType<typeof setInterval> | undefined;
	// Orchestration publishes its widget here before approval, while fan-out,
	// synthesis and review still own the table.
	let runningProgressWidget: MoaProgressWidget | undefined;
	// In-session implementer telemetry, reset each time implementation starts.
	let implementationOutputTracker: OutputTokenAccount | undefined;
	let implementationMessages: Message[] = [];
	const implementationPartial = new PartialAssistantAssembler();
	let implementationUsage: UsageStats | undefined;
	let implementationContextTokens: number | undefined;
	let implementationTurns = 0;
	let implementationToolCalls = 0;
	// Older pi hosts have no before-settle boundary; enforce its veto only after
	// this host has exposed the boundary.
	let settleBoundarySeen = false;
	let verificationPermittedAtSettle = false;
	let providerEnvBeforePlanMode: Record<string, string | undefined> | undefined;
	const persistence = new PlanModeStatePersistence(pi);
	// Tracks whether rpiv's ask_user_question (or whichever extension registers
	// that tool) is currently blocking the user. Owned by this controller rather
	// than a module singleton so the fake-`pi` tests stay self-contained and no
	// state leaks across sessions.
	const askUserQuestionTracker = createAskUserQuestionTracker(pi, () => {
		const widget = runningProgressWidget ?? activeProgressWidget;
		if (askUserQuestionTracker.isActive()) widget?.pauseElapsed();
		else widget?.resumeElapsed();
		if (lastFooterCtx) {
			updateStatus(lastFooterCtx);
			syncProgramStatus(lastFooterCtx);
		}
	});
	// Subscribe immediately so the blocked flag is live from extension load, not
	// only after the first session_start (which the test harnesses never fire).
	// onSessionStart still resets + re-subscribes for the reload/stuck-flag case.
	askUserQuestionTracker.ensureSubscribed();

	const resetImplementationTranscript = (): void => {
		implementationMessages = [];
		implementationPartial.clear();
	};
	const currentThinkingLevel = (): ThinkingLevel => pi.getThinkingLevel();
	const stopActiveProgressWidget = (): void => {
		activeProgressWidget?.stopWidget();
		activeProgressWidget = undefined;
	};
	const resetImplementationCounters = (): void => {
		lastImplementationStopReason = undefined;
		lastImplementationReport = undefined;
		resetImplementationTranscript();
		implementationUsage = undefined;
		implementationContextTokens = undefined;
		implementationTurns = 0;
		implementationToolCalls = 0;
		verificationPermittedAtSettle = false;
	};
	const resetImplementationState = (): void => {
		implementationPending = false;
		implementationOutputTracker = undefined;
		resetImplementationCounters();
		stopActiveProgressWidget();
	};
	const persistState = (): void => persistence.persist({
		enabled: planModeEnabled,
		slug: planSlug ?? getPlanSlug(),
		repoPlanSlug: planRepoSlug,
		needsExitReminder,
		moaInfo: activeRunMoaInfo,
		implementationHandoff,
		toolsBeforePlanMode,
	});
	const footerState = (ctx: ExtensionContext): MoaFooterState => {
		if (footerError) return "error";
		// The states inference cannot see: the questionnaire and exit_plan_mode's
		// plan review block the user from inside an active agent run, so isIdle()
		// is false while waiting.
		if (askUserQuestionTracker.isActive() || userWaits > 0) return "waiting";
		if (!ctx.isIdle() || implementationPending || activeCancelSession?.run) return "working";
		return "waiting";
	};
	const moaProgramStatus = (ctx: ExtensionContext): MoaProgramStatus => {
		const widget = runningProgressWidget ?? activeProgressWidget;
		const phase = widget?.activePhase();
		const inFlight = activeCancelSession?.run !== undefined || implementationPending || workHolds > 0;
		return deriveMoaProgramStatus({
			piRunActive: !ctx.isIdle(),
			inFlight,
			engaged: inFlight || verificationInFlight || implementationRetryInFlight || runningProgressWidget !== undefined,
			awaitingUser: askUserQuestionTracker.isActive() || userWaits > 0,
			widget: widget ? { waiting: widget.isWaitingForUser(), phase: phase ? widget.phaseLabel(phase) : undefined } : undefined,
			title: activeCancelSession?.title,
		});
	};
	const syncProgramStatus = (ctx: ExtensionContext): void => {
		try {
			programStatus.sync(moaProgramStatus(ctx), footerError ?? pi.getSessionName?.());
		} catch {
			// Stale ctx after /reload; the next session_start re-attaches.
		}
	};
	const renderFooter = (ctx: ExtensionContext): string | undefined => {
		const runActive = implementationPending || activeProgressWidget !== undefined || activeCancelSession?.run !== undefined;
		if (!planModeEnabled && !runActive && !footerError) return undefined;
		const dot = ctx.ui.theme.fg(FOOTER_DOT_COLOR[footerState(ctx)], FOOTER_DOT);
		const label = planModeEnabled ? "MoA Fusion (plan mode)" : "MoA Fusion";
		return `${dot} ${ctx.ui.theme.fg("dim", label)}`;
	};
	// Do not sync OSC 7501 here: this runs inside pi event handlers, before pi's own reporter writes.
	const updateStatus = (ctx: ExtensionContext): void => {
		try {
			const rendered = renderFooter(ctx);
			if (rendered === lastRenderedFooter) return;
			lastRenderedFooter = rendered;
			ctx.ui.setStatus(FOOTER_STATUS_KEY, rendered);
			lastFooterCtx = ctx;
		} catch {
			// pi's ctx getters throw once the ctx is stale (post-/reload). Stop
			// touching it until the next live event supplies a fresh context.
			lastFooterCtx = undefined;
		}
	};
	const stopFooterTicker = (): void => {
		if (footerTimer) clearInterval(footerTimer);
		footerTimer = undefined;
	};
	const startFooterTicker = (ctx: ExtensionContext): void => {
		stopFooterTicker();
		lastFooterCtx = ctx;
		if (ctx.mode !== "tui") return;
		// Subprocess phases fire no pi events, so repaint on the shared UI pulse.
		// The dirty-check avoids repeated status writes while state is unchanged.
		footerTimer = setInterval(() => {
			const tickCtx = lastFooterCtx;
			if (tickCtx) {
				updateStatus(tickCtx);
				syncProgramStatus(tickCtx);
			}
		}, UI_TICK_MS);
		footerTimer.unref();
	};
	/** Report the user as needed while `task` (a review overlay) waits on them, even inside a pi turn. */
	const whileWaitingForUser = async <T>(ctx: ExtensionContext, task: () => Promise<T>): Promise<T> => {
		const generation = userWaitGeneration;
		const refresh = (): void => {
			updateStatus(ctx);
			syncProgramStatus(ctx);
		};
		userWaits++;
		refresh();
		try {
			return await task();
		} finally {
			if (generation === userWaitGeneration) userWaits = Math.max(0, userWaits - 1);
			refresh();
		}
	};
	const getPlanModeTools = (activeToolNames: string[]): string[] => {
		const filtered = activeToolNames.filter((name) => PLAN_MODE_READ_ONLY_TOOLS.has(name));
		const customTools = PLAN_MODE_CUSTOM_TOOLS.filter((name) => name !== ASK_USER_QUESTION_TOOL_NAME || isAskUserQuestionInstalled(pi));
		return [...new Set([...filtered, ...customTools])];
	};
	/**
	 * Every registered tool except the plan-only ones — the safe fallback when no
	 * trustworthy snapshot exists. Note this can restore a tool the user had
	 * deliberately deactivated; that is strictly better than leaving the
	 * implementer read-only, and only affects sessions saved before this field
	 * existed. Deduped because registration re-adds already-present tools.
	 */
	const fullLoadoutFallback = (): string[] => {
		const registered = [...new Set(
			pi.getAllTools().map((tool) => tool.name).filter((name) => !PLAN_ONLY_REGISTERED_TOOLS.includes(name)),
		)];
		// An empty registered list would strip every tool; prefer the active set.
		if (registered.length > 0) return registered;
		return [...new Set(pi.getActiveTools().filter((name) => !PLAN_ONLY_REGISTERED_TOOLS.includes(name)))];
	};
	const applyReadOnlyProviderEnv = (): void => {
		if (providerEnvBeforePlanMode === undefined) {
			providerEnvBeforePlanMode = {};
			for (const key of Object.keys(READ_ONLY_SUBAGENT_ENV)) providerEnvBeforePlanMode[key] = process.env[key];
		}
		Object.assign(process.env, READ_ONLY_SUBAGENT_ENV);
	};
	const restoreReadOnlyProviderEnv = (): void => {
		if (providerEnvBeforePlanMode === undefined) return;
		for (const [key, value] of Object.entries(providerEnvBeforePlanMode)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		providerEnvBeforePlanMode = undefined;
	};
	const enablePlanModeTools = (): void => {
		if (toolsBeforePlanMode === undefined) {
			// 0.86.0 restores tools from the transcript before session_start, and a
			// leaked plan-only set is possible mid-session, so an "active" set that
			// contains plan-only tools is the plan loadout, not the user's.
			const active = pi.getActiveTools();
			toolsBeforePlanMode = active.some((name) => PLAN_ONLY_REGISTERED_TOOLS.includes(name))
				? fullLoadoutFallback()
				: active;
		}
		applyReadOnlyProviderEnv();
		pi.setActiveTools(getPlanModeTools(toolsBeforePlanMode));
	};
	/**
	 * Plan-only tools are kept out of normal mode by removing them from the
	 * active set, not with pi 0.99's `prepareLoadout` / `hiddenDeclarations`:
	 * - Hidden tools stay active. `getActiveTools()` would always list
	 *   write_plan, exit_plan_mode, and mf_plan_subagent, so the contamination
	 *   checks in `enablePlanModeTools` and `validateToolLoadoutSnapshot` would
	 *   treat every loadout as poisoned and swap the user's real one for
	 *   `fullLoadoutFallback()` on every entry and resume, contradicting
	 *   plan-tool-leak and plan-resume-tool-restore.
	 * - Hidden tools stay callable. pi rejects calls to inactive tools; a hidden
	 *   one would run with only its `isEnabled` guard in the way. It cannot
	 *   replace the plan-mode read-only narrowing either: hidden bash/edit/write
	 *   would still run.
	 * - The hook runs only while its host tool is active. Outside plan mode that
	 *   is enter_plan_mode alone; drop it via --tools or the tool picker and all
	 *   three declarations leak.
	 * - After resume or /tree, 0.99.2 strips the hidden declarations only while
	 *   the host tool is active. The model still sees the plan-only tools when
	 *   the host is inactive, on pre-0.99 hosts (peerDependencies are "*" and
	 *   they ignore the hook), and through earlier tool calls in history, which
	 *   the projection does not filter.
	 * - A capability gate would only add surface: older hosts still need this
	 *   path, so both mechanisms would ship.
	 * - The saving is two tool-change deltas per planning round, and this is
	 *   already a no-op when the set is clean.
	 */
	const deactivatePlanOnlyTools = (): void => {
		const active = pi.getActiveTools();
		const filtered = active.filter((name) => !PLAN_ONLY_REGISTERED_TOOLS.includes(name));
		if (filtered.length !== active.length) pi.setActiveTools(filtered);
	};
	const restoreNormalModeTools = (): void => {
		const restored = toolsBeforePlanMode ?? pi.getActiveTools();
		restoreReadOnlyProviderEnv();
		pi.setActiveTools(restored);
		deactivatePlanOnlyTools();
		toolsBeforePlanMode = undefined;
	};
	const questionnaireBusy = (ctx: ExtensionContext): boolean => {
		if (!askUserQuestionTracker.isActive()) return false;
		ctx.ui.notify("Answer or dismiss the ask_user_question questionnaire first.", "warning");
		return true;
	};
	const toggleLivePreviewWidget = (ctx: ExtensionContext): boolean => {
		if (questionnaireBusy(ctx)) return false;
		if (activeCancelSession?.overlayOpen || activeObserveSession?.overlayOpen) return false;
		const widget = runningProgressWidget ?? activeProgressWidget;
		if (!widget) {
			ctx.ui.notify("No MoA live preview is showing.", "warning");
			return false;
		}
		const visible = widget.togglePreview();
		ctx.ui.notify(visible ? "Live preview shown." : "Live preview hidden.");
		return true;
	};
	const openCancelOverlayIfActive = (ctx: ExtensionContext): boolean => {
		const session = activeCancelSession;
		if (!session || session.overlayOpen || !session.run || ctx.mode !== "tui") return false;
		// Silent: a live questionnaire owns the keyboard (Esc/F4 pass through to
		// it), so mf-plan must not open a competing overlay. Returns false so the
		// raw key listeners treat the key as unconsumed.
		if (askUserQuestionTracker.isActive()) return false;
		session.overlayOpen = true;
		void showCancelOverlay(ctx, session).finally(() => { session.overlayOpen = false; });
		return true;
	};
	const openObserveOverlayIfActive = (ctx: ExtensionContext): boolean => {
		const session = activeObserveSession;
		if (!session || session.overlayOpen || ctx.mode !== "tui") return false;
		// Silent, as above: a live questionnaire owns the keyboard.
		if (askUserQuestionTracker.isActive()) return false;
		session.overlayOpen = true;
		void showObserveOverlay(ctx, session).finally(() => { session.overlayOpen = false; });
		return true;
	};
	const abortPlanMode = (ctx: ExtensionContext): void => {
		planModeEnabled = false;
		footerError = undefined;
		restoreNormalModeTools();
		updateStatus(ctx);
		persistState();
	};
	const exitPlanMode = (ctx: ExtensionContext): void => {
		planModeEnabled = false;
		footerError = undefined;
		needsExitReminder = true;
		restoreNormalModeTools();
		ctx.ui.notify("Plan mode disabled. Full access restored.");
		updateStatus(ctx);
		persistState();
	};
	const activatePlanMode = (ctx: ExtensionContext, clearRunInfo: boolean): void => {
		planModeEnabled = true;
		footerError = undefined;
		needsExitReminder = false;
		planSlug = getPlanSlug();
		lastReentryState = getPlan() !== null;
		if (clearRunInfo) activeRunMoaInfo = undefined;
		resetImplementationState();
		enablePlanModeTools();
		updateStatus(ctx);
		persistState();
	};
	const clearCompletedPlan = async (ctx: ExtensionContext): Promise<void> => {
		if (questionnaireBusy(ctx)) return;
		const session = activeCancelSession;
		if (session?.run) {
			ctx.ui.notify("An MoA run is in progress — cancel it before clearing plan state.", "warning");
			return;
		}
		if (session) {
			ctx.ui.notify("Close the open plan prompt or picker before clearing plan state.", "warning");
			return;
		}
		if (!planModeEnabled && getPlan() === null) {
			ctx.ui.notify("No active or completed plan to clear.");
			return;
		}
		if (ctx.hasUI) {
			const confirmed = await ctx.ui.confirm(
				"Clear completed plan?",
				"The next /mf-plan starts a fresh planning round with a new plan file. The approved plan stays saved in .pi/mf-plan/ and can still be re-implemented with /mf-plan-implement.",
			);
			if (!confirmed) return;
		}
		if (planModeEnabled) exitPlanMode(ctx);
		resetPlanSlug();
		planSlug = undefined;
		planRepoSlug = undefined;
		lastReentryState = false;
		activeRunMoaInfo = undefined;
		resetImplementationState();
		footerError = undefined;
		updateStatus(ctx);
		persistState();
		ctx.ui.notify("Plan state cleared — the next /mf-plan starts a fresh planning round.");
	};
	const beginInteractive = (ctx: ExtensionContext): void => { activatePlanMode(ctx, false); };
	const enterFromTool = async (ctx: ExtensionContext, prompt: string | undefined): Promise<boolean> => {
		activatePlanMode(ctx, true);
		if (prompt) await saveSubmittedPlanPrompt(ctx, prompt);
		return lastReentryState;
	};
	async function saveSubmittedPlanPrompt(ctx: ExtensionContext, prompt: string): Promise<void> {
		planRepoSlug = await withWorkingOverlay(
			ctx,
			planNamingOverlay("plan", () => slugifyPlanName(prompt)),
			(signal) => summarizePlanPromptName(ctx, prompt, { signal }),
		);
		persistState();
		saveRepoPlanFile(prompt, ctx.cwd, planRepoSlug, "plan-prompt");
	}
	const saveApprovedPlanToRepo = (ctx: ExtensionContext, plan: string): void => {
		if (planRepoSlug) saveRepoPlanFile(plan, ctx.cwd, planRepoSlug, "plan");
	};
	const moaRunHost: MoaRunHost = {
		pi,
		getPlanRepoSlug: () => planRepoSlug,
		getActiveObserveSession: () => activeObserveSession,
		setActiveObserveSession: (session) => { activeObserveSession = session; },
		getActiveRunMoaInfo: () => activeRunMoaInfo,
		setActiveRunMoaInfo: (info) => { activeRunMoaInfo = info; },
		persistState,
		currentThinkingLevel,
		applyImplementingSelection: (ctx, selection, notice) => applyImplementingSelection(pi, ctx, selection, notice),
		exitPlanMode,
		saveApprovedPlanToRepo,
		getImplementationHandoff: () => implementationHandoff,
		setImplementationHandoff: (handoff) => {
			implementationHandoff = handoff;
			persistState();
		},
		markImplementationPending: (ctx) => {
			footerError = undefined;
			implementationPending = true;
			implementationOutputTracker = new OutputTokenAccount();
			resetImplementationCounters();
			// Reconstruct the table for a resumed run that never adopted one (e.g.
			// /mf-plan-implement after a restart). In-run paths already hold the
			// adopted widget, so this only fires when none exists; single-model
			// exit_plan_mode passes no ctx and has no MoA info, so it is skipped.
			if (!activeProgressWidget && ctx && activeRunMoaInfo && implementationHandoff?.model) {
				const widget = new MoaProgressWidget(ctx, (ref) => resolveContextWindow(ctx, ref), {
					minimalFanoutHeader: loadMoaConfig().minimalFanoutHeader,
				}, planRepoSlug);
				widget.setPhaseModels({
					Plan: activeRunMoaInfo.proposers,
					Synthesize: activeRunMoaInfo.synthesizer,
					Implement: implementationHandoff.model,
					Verify: implementationHandoff.verifier,
				});
				widget.switchToImplementing(implementationHandoff.model, "implementing plan", implementationHandoff.thinking);
				activeProgressWidget = widget;
			}
			if (ctx) updateStatus(ctx);
		},
		noteRunError: (ctx, message) => {
			footerError = message;
			updateStatus(ctx);
		},
		adoptProgressWidget: (widget) => {
			if (activeProgressWidget && activeProgressWidget !== widget) activeProgressWidget.stopWidget();
			activeProgressWidget = widget;
		},
		getActiveProgressWidget: () => activeProgressWidget,
		getRunningProgressWidget: () => runningProgressWidget,
		setRunningProgressWidget: (widget) => { runningProgressWidget = widget; },
		stopActiveProgressWidget,
		setActiveCancelSession: (session) => { activeCancelSession = session; },
	};

	return {
		pi,
		isEnabled: () => planModeEnabled,
		currentThinkingLevel,
		beginInteractive,
		enterFromTool,
		abortPlanMode,
		exitPlanMode,
		deactivatePlanOnlyTools,
		clearCompletedPlan,
		openCancelOverlayIfActive,
		openObserveOverlayIfActive,
		toggleLivePreview: (ctx: ExtensionContext): void => {
			toggleLivePreviewWidget(ctx);
		},
		isAskUserQuestionActive: () => askUserQuestionTracker.isActive(),
		questionnaireBusy,
		getActiveCancelSession: () => activeCancelSession,
		setActiveCancelSession: (session: CancelSession | undefined) => { activeCancelSession = session; },
		/** Count a MoA subprocess stretch that publishes no cancel session as working. */
		holdWork: (): (() => void) => {
			const generation = workHoldGeneration;
			workHolds++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				if (generation === workHoldGeneration) workHolds = Math.max(0, workHolds - 1);
			};
		},
		whileWaitingForUser,
		getActiveObserveSession: () => activeObserveSession,
		getLastReentryState: () => lastReentryState,
		clearActiveRunMoaInfo: () => { activeRunMoaInfo = undefined; persistState(); },
		setActiveRunMoaInfo: (info: MfPlanInfo | undefined) => { activeRunMoaInfo = info; persistState(); },
		getActiveRunMoaInfo: () => activeRunMoaInfo,
		getPlanRepoSlug: () => planRepoSlug,
		setPlanRepoSlug: (slug: string) => { planRepoSlug = slug; },
		getImplementationHandoff: moaRunHost.getImplementationHandoff,
		setImplementationHandoff: moaRunHost.setImplementationHandoff,
		markImplementationPending: moaRunHost.markImplementationPending,
		isImplementationPending: () => implementationPending,
		persistState,
		saveSubmittedPlanPrompt,
		saveApprovedPlanToRepo,
		moaRunHost,
		applyImplementingSelection: moaRunHost.applyImplementingSelection,
		onAgentStart: (_event: AgentStartEvent, ctx: ExtensionContext) => {
			programStatus.notePiReport();
			footerError = undefined;
			updateStatus(ctx);
		},
		onMessageStart: (event: MessageStartEvent) => {
			if (!implementationPending || !activeProgressWidget) return;
			if (event.message.role === "assistant") {
				implementationOutputTracker?.messageStart(event.message);
				implementationPartial.start(event.message);
			}
		},
		onMessageUpdate: (event: MessageUpdateEvent) => {
			if (!implementationPending || !activeProgressWidget) return;
			implementationOutputTracker?.messageUpdate(event.assistantMessageEvent);
			const snapshot = implementationOutputTracker?.snapshot();
			if (snapshot) activeProgressWidget.updateRoleOutput("Implement", snapshot.tokens, snapshot.revision);
			implementationPartial.apply(event.assistantMessageEvent);
			activeProgressWidget.updateRoleTranscript("Implement", implementationMessages, implementationPartial.snapshot());
		},
		onToolExecutionStart: (event: ToolExecutionStartEvent) => {
			if (!implementationPending || !activeProgressWidget) return;
			implementationToolCalls++;
			activeProgressWidget.updateRoleActivity("Implement", formatToolActivity(event.toolName, event.args));
		},
		onMessageEnd: (event: MessageEndEvent, ctx: ExtensionContext) => {
			if (!implementationPending) return;
			const msg = event.message as { role?: string; stopReason?: string; content?: unknown; usage?: AssistantUsageLike };
			if (msg.role === "assistant") {
				lastImplementationStopReason = msg.stopReason;
				const text = extractAssistantText(msg.content);
				if (text) lastImplementationReport = text.slice(-IMPLEMENTATION_REPORT_MAX_CHARS);

				implementationOutputTracker?.messageEnd(event.message);
				// Exact usage supersedes the streamed word estimate; the revision bump
				// lets the meter reset rather than metering the correction as output.
				const output = implementationOutputTracker?.snapshot();
				if (output && activeProgressWidget) activeProgressWidget.updateRoleOutput("Implement", output.tokens, output.revision);
				implementationUsage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0, turns: 0, toolCalls: 0 };
				if (msg.usage) {
					implementationUsage.input += nonnegative(msg.usage.input);
					implementationUsage.output += nonnegative(msg.usage.output);
					implementationUsage.cacheRead += nonnegative(msg.usage.cacheRead);
					implementationUsage.cacheWrite += nonnegative(msg.usage.cacheWrite);
					implementationUsage.cacheWrite1h += nonnegative(msg.usage.cacheWrite1h);
					implementationUsage.cost += nonnegative(msg.usage.cost?.total);
					if (typeof msg.usage.totalTokens === "number" && msg.usage.totalTokens >= 0) {
						implementationContextTokens = msg.usage.totalTokens;
					}
				}
				implementationTurns++;
				if (activeProgressWidget && implementationHandoff?.model) {
					activeProgressWidget.updateRoleUsage(
						"Implement",
						implementationContextTokens,
						implementationTurns,
						implementationToolCalls,
						resolveModelCost(ctx, implementationHandoff.model, implementationUsage),
					);
				}
				implementationPartial.clear();
			}
			if (event.message.role === "assistant" || event.message.role === "toolResult") {
				implementationMessages.push(event.message);
				implementationMessages = implementationMessages.slice(-IMPLEMENTATION_TRANSCRIPT_MESSAGE_LIMIT);
				activeProgressWidget?.updateRoleTranscript("Implement", implementationMessages);
			}
		},
		onAgentBeforeSettle: (event: AgentBeforeSettleEvent, ctx: ExtensionContext) => {
			settleBoundarySeen = true;
			verificationPermittedAtSettle = false;
			try {
				const stopReason = lastImplementationStopReason;
				// KEEP IN LOCKSTEP with onAgentSettled's verification branch below.
				// exit_plan_mode marks implementation pending before the follow-up has
				// run, so implementationTurns distinguishes that planning boundary.
				const verificationWillDispatch = implementationPending
					&& implementationTurns > 0
					&& event.context.pendingMessages.length === 0
					&& event.outcome !== "aborted"
					&& event.outcome !== "error"
					&& !implementationTurnFailed(stopReason)
					&& stopReason !== "aborted"
					&& stopReason !== "toolUse"
					&& implementationHandoff !== undefined
					&& (implementationHandoff.verifier ?? loadMoaConfig().verifier) !== undefined;
				verificationPermittedAtSettle = verificationWillDispatch;

				const branch = readBranchEntries(ctx);
				const persistedOmissions = new Set(
					branch
						.filter((entry) => entry.type === "context_edit" && entry.replacement === null && typeof entry.targetId === "string")
						.map((entry) => entry.targetId as string),
				);
				// A different extension can invalidate the combined boundary proposal.
				// Forget locally proposed edits that did not reach the branch so they are
				// retried rather than suppressed for the rest of this process.
				for (const id of omittedEntryIds) {
					if (!persistedOmissions.has(id)) omittedEntryIds.delete(id);
				}
				const drafts: SessionBoundaryDraft[] = [];

				// Persist plan-instruction omissions after plan mode exits. This is
				// additive to onContext's per-request filter and repairs older sessions.
				if (!planModeEnabled) {
					drafts.push(...collectOmissionDrafts(branch, isPlanInstructionEntry, omittedEntryIds));
				}
				if (!verificationInFlight) {
					drafts.push(...collectOmissionDrafts(branch, isVerificationPendingEntry, omittedEntryIds));
				}

				if (verificationWillDispatch) {
					drafts.push({
						type: "custom_message",
						customType: VERIFICATION_PENDING_CONTEXT_TYPE,
						content: buildVerificationPendingMessage(implementationHandoff?.planFilePath),
						display: false,
					});
				}

				if (drafts.length === 0) return undefined;
				for (const draft of drafts) {
					if (draft.type === "context_edit") omittedEntryIds.add(draft.targetId);
				}
				return { entries: [...event.entries, ...drafts] };
			} catch {
				// A thrown boundary handler could reject every proposed entry.
				return undefined;
			}
		},
		onAgentSettled: (event: AgentSettledEvent, ctx: ExtensionContext) => {
			programStatus.notePiReport();
			setImmediate(() => syncProgramStatus(ctx));
			updateStatus(ctx);
			const verificationPermitted = verificationPermittedAtSettle;
			verificationPermittedAtSettle = false;
			if (!implementationPending) return;
			implementationPending = false;
			// pi >= 1.1 reports a cancel that never produced an aborted assistant
			// message (e.g. cancelled mid-tool); older pi omits the field.
			const runAborted = event.aborted === true;
			const stopReason = lastImplementationStopReason;
			const report = lastImplementationReport;
			lastImplementationStopReason = undefined;
			lastImplementationReport = undefined;

			// Settle the Implement row before any retry/verify routing. Aborted
			// runs stop the table outright (no verification follows).
			if (activeProgressWidget) {
				if (implementationTurnFailed(stopReason) && !runAborted) {
					activeProgressWidget.settleRoleRow("Implement", "error");
				} else if (stopReason === "aborted" || runAborted) {
					activeProgressWidget.settleRoleRow("Implement", "cancelled");
					stopActiveProgressWidget();
				} else {
					activeProgressWidget.settleRoleRow("Implement", "done");
				}
			}

			// Both async flows below outlive this handler and may reject after a
			// /reload (or session swap) has made `ctx` stale. pi's ctx getters then
			// throw synchronously, so the rejection handler must not touch ctx.ui
			// unguarded — an exception inside .catch becomes an unhandled rejection
			// that takes the whole process down.
			const reportFlowFailure = (flow: string) => (err: unknown) => {
				const detail = err instanceof Error ? err.message : String(err);
				try {
					footerError = `${flow} could not run: ${detail}`;
					updateStatus(ctx);
					ctx.ui.notify(`${flow} could not run: ${detail}`, "error");
				} catch {
					// ctx is stale (replaced/reloaded); nothing left to notify against.
				}
			};
			if (implementationTurnFailed(stopReason) && implementationHandoff && !runAborted) {
				implementationRetryInFlight = true;
				void runImplementationRetryFlow(ctx, moaRunHost, implementationHandoff)
					.catch(reportFlowFailure("Implementation retry"))
					.finally(() => { implementationRetryInFlight = false; });
				return;
			}
			// Older hosts omit the settled aborted flag for mid-tool cancellation, leaving
			// toolUse as the last stop reason.
			if (stopReason === "aborted" || stopReason === "toolUse" || runAborted) return;
			if (settleBoundarySeen && !verificationPermitted) return;
			if (!implementationHandoff) return;
			// KEEP IN LOCKSTEP with verificationWillDispatch in onAgentBeforeSettle.
			const verifier = implementationHandoff.verifier ?? loadMoaConfig().verifier;
			if (verifier) {
				verificationInFlight = true;
				void runImplementationVerification(ctx, moaRunHost, { ...implementationHandoff, verifier }, report)
					.catch(reportFlowFailure("Verification"))
					.finally(() => { verificationInFlight = false; });
			}
		},
		onContext: async (event: { messages: AgentMessage[] }) => {
			if (planModeEnabled) return;
			return { details: undefined, messages: event.messages.filter((message) => {
				const msg = message as AgentMessage & { customType?: string };
				if (msg.customType === PLAN_MODE_CONTEXT_TYPE || msg.customType === PLAN_EXIT_CONTEXT_TYPE) return false;
				if (msg.role !== "user") return true;
				return !isPlanModeInstructionText(msg.content);
			}) };
		},
		onBeforeAgentStart: async (event?: Partial<Pick<BeforeAgentStartEvent, "messageType">>) => {
			// pi >= 1.2 also fires this for runs another extension starts with
			// sendMessage(..., { triggerTurn: true }). Those must neither receive plan
			// instructions nor consume the one-shot exit reminder meant for the user's
			// next prompt. Older hosts omit messageType and only fire for user runs.
			if (event?.messageType === "custom") {
				if (!planModeEnabled) deactivatePlanOnlyTools();
				return;
			}
			if (needsExitReminder) {
				needsExitReminder = false;
				// The reminder turn is also the first normal-mode turn: repair a
				// leaked plan-only loadout here too, not from the next turn on.
				if (!planModeEnabled) deactivatePlanOnlyTools();
				persistState();
				return { message: { customType: PLAN_EXIT_CONTEXT_TYPE, content: buildPlanModeExitInstructions(), display: false } };
			}
			if (!planModeEnabled) {
				deactivatePlanOnlyTools();
				return;
			}
			const instructions = lastReentryState ? buildPlanModeReentryInstructions() : buildPlanModeInstructions(isAskUserQuestionInstalled(pi));
			if (lastReentryState) lastReentryState = false;
			return { message: { customType: PLAN_MODE_CONTEXT_TYPE, content: instructions, display: false } };
		},
		onSessionStart: async (_event: unknown, ctx: ExtensionContext) => {
			unsubscribeLivePreviewInput?.();
			unsubscribeLivePreviewInput = undefined;
			installShippedAgents();
			planModeEnabled = false;
			toolsBeforePlanMode = undefined;
			restoreReadOnlyProviderEnv();
			needsExitReminder = false;
			planSlug = undefined;
			planRepoSlug = undefined;
			lastReentryState = false;
			activeRunMoaInfo = undefined;
			activeCancelSession = undefined;
			activeObserveSession = undefined;
			implementationHandoff = undefined;
			verificationInFlight = false;
			implementationRetryInFlight = false;
			workHolds = 0;
			workHoldGeneration++;
			userWaits = 0;
			userWaitGeneration++;
			programStatus.reset();
			omittedEntryIds.clear();
			footerError = undefined;
			lastRenderedFooter = undefined;
			lastFooterCtx = undefined;
			resetImplementationState();
			// Clear any blocked flag left by a questionnaire that died without its
			// finally (a fresh session must not inherit a stuck "answer first" gate),
			// then re-subscribe (retaining the handle means no stacked handlers).
			askUserQuestionTracker.reset();
			askUserQuestionTracker.ensureSubscribed();
			persistence.reset();
			resetPlanSlug();
			if (pi.getFlag("mf-plan") === true) planModeEnabled = true;
			const restored = latestPlanModeStateEntry(ctx.sessionManager.getEntries());
			const restoredPlanModeWasEnabled = restored?.enabled === true;
			if (restored) {
				planModeEnabled = restored.enabled ?? planModeEnabled;
				needsExitReminder = restored.needsExitReminder ?? false;
				if (isValidPlanSlug(restored.slug) && setPlanSlug(restored.slug)) planSlug = restored.slug;
				planRepoSlug = isValidPlanSlug(restored.repoPlanSlug) ? restored.repoPlanSlug : undefined;
				activeRunMoaInfo = validateMfPlanInfo(restored.moaInfo);
				implementationHandoff = validateImplementationHandoff(restored.implementationHandoff);
				toolsBeforePlanMode = validateToolLoadoutSnapshot(restored.toolsBeforePlanMode);
			}
			if (planModeEnabled) {
				lastReentryState = getPlan() !== null;
				// A persisted plan-mode session had its loadout restored from the transcript
				// before this handler ran (#9548), so the active set is the plan loadout, not
				// the user's. Only the persisted snapshot or the registered loadout can be
				// trusted here. The flag-only path (no entry) is excluded: there plan mode
				// never ran, so the active set really is the user's.
				const repairedLoadoutSnapshot = restoredPlanModeWasEnabled && toolsBeforePlanMode === undefined;
				if (repairedLoadoutSnapshot) toolsBeforePlanMode = fullLoadoutFallback();
				enablePlanModeTools();
				// Re-persist the restored (and, if needed, repaired) snapshot so later
				// resumes of this session see the same trustworthy loadout.
				if (restoredPlanModeWasEnabled) persistState();
			} else {
				deactivatePlanOnlyTools();
			}
			try {
				if (collectOmissionDrafts(readBranchEntries(ctx), isVerificationPendingEntry, new Set()).length > 0) {
					ctx.ui.notify("The previous session ended before plan verification finished — the last implementation is unverified. Run /mf-plan-implement to verify it.", "warning");
				}
			} catch {
				// A stale session-start context cannot be notified safely.
			}
			updateStatus(ctx);
			programStatus.attach(ctx.mode === "tui" ? captureProgramStatusSink(ctx.ui) : undefined);
			startFooterTicker(ctx);
			if (ctx.mode === "tui" && typeof ctx.ui.onTerminalInput === "function") {
				unsubscribeLivePreviewInput = ctx.ui.onTerminalInput((data) => {
					if (process.env.MOA_PLAN_DEBUG_KEYS === "1") ctx.ui.notify(`MoA terminal input: ${JSON.stringify(data)}`, "info");
					if (!matchesFunctionKeyPress(data, Key.f2)) return undefined;
					if (questionnaireBusy(ctx)) return undefined;
					if (activeCancelSession?.overlayOpen || activeObserveSession?.overlayOpen) return undefined;
					return toggleLivePreviewWidget(ctx) ? { consume: true } : undefined;
				});
			}
		},
		onSessionShutdown: (_event: { reason: string }) => {
			implementationPending = false;
			verificationInFlight = false;
			implementationRetryInFlight = false;
			workHolds = 0;
			workHoldGeneration++;
			userWaits = 0;
			userWaitGeneration++;
			programStatus.reset();
			programStatus.detach();
			omittedEntryIds.clear();
			lastImplementationStopReason = undefined;
			lastImplementationReport = undefined;
			resetImplementationTranscript();
			stopActiveProgressWidget();
			runningProgressWidget = undefined;
			restoreReadOnlyProviderEnv();
			cleanupTrackedProcesses();
			unsubscribeLivePreviewInput?.();
			unsubscribeLivePreviewInput = undefined;
			stopFooterTicker();
			footerError = undefined;
			lastFooterCtx = undefined;
			lastRenderedFooter = undefined;
		},
	};
}

export type PlanModeController = ReturnType<typeof createPlanModeController>;
