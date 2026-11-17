/**
 * Adapters between the extension's hand-written overlay surface and the generated
 * `/moa/*` dialogs (converted from `../opentui-dialogs`).
 *
 * Hand-written. Each `open*` function builds the generated dialog's props from the
 * extension's state and maps its result back into the shape the existing call sites
 * already consume, so a call site can prefer a generated dialog when the terminal
 * fits it and fall back to the older overlay otherwise.
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getModelCatalogue } from "@underactive/pi-topping-primitives/models";
import { showOpenTuiDialog } from "@underactive/pi-topping-opentui/host";
import { createElement } from "react";
import { CHAT_VALUE, type Conflict, type ConflictAnswer, type ConflictOption } from "../moa/conflicts.ts";
import type { ModelRef, ThinkingLevel } from "../shared/modelRefs.ts";
import { DIALOG_MAX_HEIGHT, MOA_CANCEL_DIALOG_SIZE, MOA_CONFLICT_DIALOG_SIZE, MOA_EXTENSION_SELECT_DIALOG_SIZE, MOA_FINDINGS_DIALOG_SIZE, MOA_MODEL_PICKER_DIALOG_SIZE, MOA_OBSERVE_DIALOG_SIZE, MOA_PLAN_REVIEW_DIALOG_SIZE, MOA_PREFLIGHT_DIALOG_SIZE, MOA_PROMPT_DIALOG_SIZE, MOA_ROSTER_DIALOG_SIZE, MOA_SETTINGS_DIALOG_SIZE, MOA_SLOTS_DEBATE_DIALOG_SIZE, MOA_SLOTS_OPINION_DIALOG_SIZE, MOA_TABLE_DIALOG_SIZE, MOA_WORKING_DIALOG_SIZE, type TerminalSize } from "./dialog-fit.ts";
import { CancelOverlay, ExtensionSelect, WorkingOverlay } from "./generated/moa/overlays.ts";
import { ModelThinkingPicker, type PickResult } from "./generated/moa/model-picker.ts";
import { ModelSlots, type SlotPick } from "./generated/moa/pickers.ts";
import { MoaPreflight, type MoaPick, type Slot } from "./generated/moa/preflight.ts";
import { PromptEditor } from "./generated/moa/prompt-editor.ts";
import { MoaTable } from "./generated/moa/progress.ts";
import { ConflictReview, type ConflictResult } from "./generated/moa/conflict.ts";
import { FindingsViewer, ObserveOverlay, PlanReview, type ReviewDecision } from "./generated/moa/review.ts";
import { type DraftRoster, RosterManager } from "./generated/moa/roster.ts";
import { MoaSettings, type SettingsDraft } from "./generated/moa/settings.ts";
import { type Level, type Model, type ModelRef as DialogModelRef, refLabel } from "./generated/moa/data.ts";
import type { CancelSession } from "../runtime/cancelRun.ts";
import type { ObserveSession } from "./observeOverlay.ts";
import type { MoaConfig, DecisionConfig } from "../config/settings.ts";
import type { PlanRoster } from "../config/rosters.ts";

/** A dialog result: `undefined` means it failed, was cancelled, or did not apply. */
export function reportDialogFailure(ctx: ExtensionContext, what: string, error: unknown): void {
	ctx.ui.notify(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
}

/** The generated dialogs' `Model` list from pi's model registry. */
export function toDialogModels(ctx: ExtensionContext, available: readonly ModelRef[]): Model[] {
	const catalogue = getModelCatalogue(ctx.modelRegistry as Parameters<typeof getModelCatalogue>[0]);
	const current = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	return available.map((ref): Model => {
		const levels = catalogue.thinkingLevelsFor(ref);
		return {
			ref,
			...(levels.length > 0 ? { levels } : {}),
			...(current !== undefined && current.provider === ref.provider && current.id === ref.id ? { current: true } : {}),
		};
	});
}

function dialogWidth(size: TerminalSize): number {
	return size.columns;
}

// ── Prompt editor ────────────────────────────────────────────────────────────

/** Generated prompt editor, matching `showPromptEditor`'s contract. */
export async function openPromptEditorDialog(
	ctx: ExtensionContext,
	title: string,
	prefill?: string,
): Promise<string | undefined> {
	try {
		return await showOpenTuiDialog<string | undefined>(
			ctx,
			(done) => createElement(PromptEditor, {
				width: dialogWidth(MOA_PROMPT_DIALOG_SIZE),
				height: MOA_PROMPT_DIALOG_SIZE.rows,
				title,
				prefill: prefill ?? "",
				onSubmit: (text: string) => done(text),
				onCancel: () => done(undefined),
			}),
			{ title, width: MOA_PROMPT_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Prompt editor", error);
		return undefined;
	}
}

// ── Model picker ─────────────────────────────────────────────────────────────

/** One model + thinking pick, as the hand-written pickers return it. */
export function pickResultOf(result: PickResult): { ref: ModelRef; thinking: ThinkingLevel } | undefined {
	if (result === "back" || result === undefined) return undefined;
	return { ref: result.ref, thinking: result.thinking };
}

/** Generated two-pane picker, matching `showModelThinkingPicker`'s contract. */
export async function openModelThinkingPickerDialog(
	ctx: ExtensionContext,
	models: Model[],
	title: string,
	defaultRef?: ModelRef,
	defaultThinking?: ThinkingLevel,
): Promise<{ ref: ModelRef; thinking: ThinkingLevel } | undefined> {
	try {
		const result = await showOpenTuiDialog<PickResult>(
			ctx,
			(done) => createElement(ModelThinkingPicker, {
				width: dialogWidth(MOA_MODEL_PICKER_DIALOG_SIZE),
				title,
				models,
				...(defaultRef ? { defaultRef } : {}),
				...(defaultThinking ? { defaultThinking } : {}),
				onDone: done,
			}),
			{ title, width: MOA_MODEL_PICKER_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return pickResultOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Model picker", error);
		return undefined;
	}
}

// ── Opinion / debate slots ───────────────────────────────────────────────────

export interface SlotsOut {
	models: ModelRef[];
	thinking: (ThinkingLevel | undefined)[];
	thinkingSelections: Record<string, ThinkingLevel>;
	rounds?: number;
}

export function slotsOutOf(result: SlotPick | undefined, rounds?: { value: number; min: number; max: number }): SlotsOut | undefined {
	if (!result) return undefined;
	const models: ModelRef[] = [];
	const thinking: (ThinkingLevel | undefined)[] = [];
	const thinkingSelections: Record<string, ThinkingLevel> = {};
	for (const slot of result.slots) {
		if (slot.ref) {
			models.push(slot.ref);
			thinking.push(slot.thinking);
			if (slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
		}
	}
	return { models, thinking, thinkingSelections, ...(result.rounds !== undefined ? { rounds: result.rounds } : {}) };
}

/** Generated slots picker, matching `showOpinionModelPicker`'s contract. */
export async function openOpinionSlotsDialog(
	ctx: ExtensionContext,
	models: Model[],
	defaults: ({ ref: ModelRef | undefined; thinking: ThinkingLevel | undefined } | undefined)[],
): Promise<SlotsOut | undefined> {
	try {
		const result = await showOpenTuiDialog<SlotPick | undefined>(
			ctx,
			(done) => createElement(ModelSlots, {
				width: dialogWidth(MOA_SLOTS_OPINION_DIALOG_SIZE),
				models,
				title: "MF Opinion — choose opinion models",
				kind: "Opinion",
				min: 1,
				max: 5,
				defaults,
				onDone: done,
			}),
			{ title: "MF Opinion — choose opinion models", width: MOA_SLOTS_OPINION_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return slotsOutOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Opinion model picker", error);
		return undefined;
	}
}

/** Generated slots picker, matching `showDebateModelPicker`'s contract. */
export async function openDebateSlotsDialog(
	ctx: ExtensionContext,
	models: Model[],
	defaults: ({ ref: ModelRef | undefined; thinking: ThinkingLevel | undefined } | undefined)[],
	rounds: number,
): Promise<SlotsOut | undefined> {
	try {
		const result = await showOpenTuiDialog<SlotPick | undefined>(
			ctx,
			(done) => createElement(ModelSlots, {
				width: dialogWidth(MOA_SLOTS_DEBATE_DIALOG_SIZE),
				models,
				title: "MF Debate — choose debating models",
				kind: "Debater",
				min: 2,
				max: 5,
				rounds: { value: rounds, min: 2, max: 6 },
				defaults,
				onDone: done,
			}),
			{ title: "MF Debate — choose debating models", width: MOA_SLOTS_DEBATE_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return slotsOutOf(result, { value: rounds, min: 2, max: 6 });
	} catch (error) {
		reportDialogFailure(ctx, "Debate model picker", error);
		return undefined;
	}
}

// ── Conflict review ──────────────────────────────────────────────────────────

function toDialogConflictOption(option: ConflictOption): { value: string; label: string; description: string; recommended?: boolean } {
	return {
		value: option.value === CHAT_VALUE ? "chat" : option.value,
		label: option.label,
		description: option.description ?? "",
		...(option.recommended ? { recommended: true } : {}),
	};
}

export function toDialogConflicts(conflicts: readonly Conflict[]): { id: string; label: string; prompt: string; options: { value: string; label: string; description: string; recommended?: boolean }[] }[] {
	return conflicts.map((conflict) => ({
		id: conflict.id,
		label: conflict.label,
		prompt: conflict.prompt,
		options: conflict.options.map(toDialogConflictOption),
	}));
}

export function conflictAnswerOf(answer: ConflictResult["answers"][number]): ConflictAnswer {
	return {
		optionValue: answer.optionValue === "chat" ? CHAT_VALUE : answer.optionValue,
		kind: answer.kind,
		...(answer.chatText !== undefined ? { chatText: answer.chatText } : {}),
	};
}

/** Generated conflict review, matching `showConflictReview`'s contract. */
export async function openConflictReviewDialog(
	ctx: ExtensionContext,
	conflicts: readonly Conflict[],
	autoReconciled?: readonly Conflict[],
): Promise<{ cancelled: boolean; answers: Map<string, ConflictAnswer> } | undefined> {
	try {
		const result = await showOpenTuiDialog<ConflictResult>(
			ctx,
			(done) => createElement(ConflictReview, {
				width: dialogWidth(MOA_CONFLICT_DIALOG_SIZE),
				conflicts: toDialogConflicts(conflicts),
				autoReconciled: autoReconciled ? toDialogConflicts(autoReconciled) : [],
				onDone: done,
			}),
			{ title: "Conflict review", width: MOA_CONFLICT_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: { cancelled: true, answers: [] } },
		);
		return {
			cancelled: result.cancelled,
			answers: new Map(result.answers.map((answer) => [answer.conflictId, conflictAnswerOf(answer)])),
		};
	} catch (error) {
		reportDialogFailure(ctx, "Conflict review", error);
		return undefined;
	}
}

// ── Verification findings ────────────────────────────────────────────────────

/** Generated findings viewer, matching `showVerificationFindings`'s contract. */
export async function openFindingsViewerDialog(ctx: ExtensionContext, markdown: string): Promise<void> {
	try {
		await showOpenTuiDialog<void>(
			ctx,
			(done) => createElement(FindingsViewer, {
				width: dialogWidth(MOA_FINDINGS_DIALOG_SIZE),
				height: MOA_FINDINGS_DIALOG_SIZE.rows,
				markdown,
				onClose: () => done(undefined),
			}),
			{ title: "Verification findings", width: MOA_FINDINGS_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Verification findings", error);
	}
}

// ── Plan review ──────────────────────────────────────────────────────────────

export interface PlanReviewInfo {
	proposers: ModelRef[];
	synthesizer: ModelRef;
	proposerPlans?: { proposerIndex: number; model: ModelRef; markdown: string }[];
	verdictsMarkdown?: string;
}

/** A plan-review decision in the call sites' shape (`"chat"`, not `{ chat }`). */
export type DialogReviewDecision = "approve" | "keep" | "edit" | "chat";

/** Generated plan review, matching `showPlanReview`'s contract. */
export async function openPlanReviewDialog(
	ctx: ExtensionContext,
	planMarkdown: string,
	info: PlanReviewInfo,
	planName?: string,
	allowChat = false,
): Promise<DialogReviewDecision | undefined> {
	try {
		const result = await showOpenTuiDialog<ReviewDecision | undefined>(
			ctx,
			(done) => createElement(PlanReview, {
				width: dialogWidth(MOA_PLAN_REVIEW_DIALOG_SIZE),
				height: MOA_PLAN_REVIEW_DIALOG_SIZE.rows,
				...(planName !== undefined ? { planName } : {}),
				synthesizer: info.synthesizer,
				proposers: info.proposers,
				allowChat,
				synthesized: planMarkdown,
				...(info.proposerPlans && info.proposerPlans.length > 0 ? { proposerPlans: info.proposerPlans.map((p) => ({ index: p.proposerIndex, model: p.model, markdown: p.markdown })) } : {}),
				...(info.verdictsMarkdown !== undefined ? { verdicts: info.verdictsMarkdown } : {}),
				onDone: (decision: ReviewDecision) => done(decision),
			}),
			{ title: planName ?? "Plan review", width: MOA_PLAN_REVIEW_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		if (result === undefined) return undefined;
		return (result === "approve" || result === "keep" || result === "edit" ? result : "chat") as DialogReviewDecision;
	} catch (error) {
		reportDialogFailure(ctx, "Plan review", error);
		return undefined;
	}
}

// ── Cancel overlay ───────────────────────────────────────────────────────────

const CANCEL_STATE_MAP: Record<string, string> = {
	running: "working",
	cancelling: "working",
	done: "done",
	error: "error",
	cancelled: "cancelled",
};

/** Generated cancel overlay, matching `showCancelOverlay`'s contract. */
export async function openCancelOverlayDialog(ctx: ExtensionContext, session: CancelSession): Promise<void> {
	const run = session.run;
	const agents = run ? run.agents.map((agent, index) => {
		const extras = session.getExtras?.(index);
		return {
			label: agent.label,
			state: CANCEL_STATE_MAP[agent.state] ?? "working",
			...(extras?.activity !== undefined ? { activity: extras.activity } : {}),
			loopCount: extras?.loopCount ?? 0,
			...(extras?.contextTokens !== undefined ? { ctx: extras.contextTokens, ctxWindow: extras.contextWindow ?? 0 } : {}),
		};
	}) : [];
	try {
		await showOpenTuiDialog<void>(
			ctx,
			(done) => createElement(CancelOverlay, {
				width: dialogWidth(MOA_CANCEL_DIALOG_SIZE),
				title: session.title,
				agents,
				onCancel: (index: number) => run?.cancel(index),
				onCancelAll: () => run?.cancelAll(),
				onClose: () => done(undefined),
			}),
			{ title: session.title, width: MOA_CANCEL_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Cancel overlay", error);
	}
}

// ── Observe overlay ──────────────────────────────────────────────────────────

function messageLines(message: { content?: unknown }): string[] {
	const content = message.content;
	if (typeof content === "string") return content.split("\n");
	if (Array.isArray(content)) return content.flatMap((block) => (block && typeof block === "object" && "text" in block && typeof (block as { text: unknown }).text === "string" ? ((block as { text: string }).text.split("\n")) : []));
	return [];
}

/** Generated observe overlay, matching `showObserveOverlay`'s contract. */
export async function openObserveOverlayDialog(ctx: ExtensionContext, session: ObserveSession): Promise<void> {
	const agents = session.agents.map((agent) => ({
		label: agent.label,
		model: agent.model,
		task: agent.task,
		state: agent.state,
		lines: [
			...agent.messages.flatMap(messageLines),
			...(agent.partial ? messageLines(agent.partial) : []),
		],
	}));
	try {
		await showOpenTuiDialog<void>(
			ctx,
			(done) => createElement(ObserveOverlay, {
				width: dialogWidth(MOA_OBSERVE_DIALOG_SIZE),
				height: MOA_OBSERVE_DIALOG_SIZE.rows,
				title: session.title,
				phase: session.phase === "synthesizing" ? "synthesizing" : "fan-out",
				agents,
				spin: 0,
				onClose: () => done(undefined),
			}),
			{ title: session.title, width: MOA_OBSERVE_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Observe overlay", error);
	}
}

// ── Verification decision (ctx.ui.select stand-in) ───────────────────────────

/** Generated `ctx.ui.select` mirror, for the post-verification decision. */
export async function openExtensionSelectDialog(
	ctx: ExtensionContext,
	title: string,
	options: string[],
): Promise<string | undefined> {
	try {
		return await showOpenTuiDialog<string | undefined>(
			ctx,
			(done) => createElement(ExtensionSelect, {
				width: dialogWidth(MOA_EXTENSION_SELECT_DIALOG_SIZE),
				title,
				options,
				onDone: (choice: string | undefined) => done(choice),
			}),
			{ title: title.split("\n")[0] ?? title, width: MOA_EXTENSION_SELECT_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Verification decision", error);
		return undefined;
	}
}

// ── Settings + rosters ───────────────────────────────────────────────────────

export function toDialogRosters(rosters: readonly PlanRoster[]): DraftRoster[] {
	return rosters.map((roster) => ({
		name: roster.name,
		proposers: roster.proposers.map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
		synthesizer: roster.synthesizer ? { ref: roster.synthesizer.ref, thinking: roster.synthesizer.thinking } : undefined,
		implementer: roster.implementer ? { ref: roster.implementer.ref, thinking: roster.implementer.thinking } : undefined,
		verifier: roster.verifier ? { ref: roster.verifier.ref, thinking: roster.verifier.thinking } : undefined,
	}));
}

export function fromDialogRosters(rosters: readonly DraftRoster[]): PlanRoster[] {
	return rosters.flatMap((roster) => {
		const synthesizer = roster.synthesizer ? { ref: roster.synthesizer.ref, thinking: roster.synthesizer.thinking } : undefined;
		const implementer = roster.implementer ? { ref: roster.implementer.ref, thinking: roster.implementer.thinking } : undefined;
		const verifier = roster.verifier ? { ref: roster.verifier.ref, thinking: roster.verifier.thinking } : undefined;
		return synthesizer && implementer && verifier
			? [{
				name: roster.name,
				proposers: roster.proposers.filter((slot): slot is { ref: ModelRef; thinking: ThinkingLevel } => slot !== undefined).map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
				synthesizer,
				implementer,
				verifier,
			}]
			: [];
	});
}

export interface SettingsDialogState {
	selections: (ModelRef | undefined)[];
	slotThinking: (ThinkingLevel | undefined)[];
	autoResolveConflicts: boolean;
	useSummaryName: boolean;
	maxConcurrentAgents: number;
	maxVerificationRepairs: number;
	minimalFanoutHeader: boolean;
	rosters: PlanRoster[];
	decision: DecisionConfig;
}

export function settingsDraftOf(state: SettingsDialogState, agents: number): SettingsDraft {
	return {
		agents: Array.from({ length: agents }, (_, index) => ({
			...(state.selections[index] ? { model: state.selections[index] } : {}),
			...(state.slotThinking[index] ? { thinking: state.slotThinking[index] } : {}),
		})),
		cheap: state.selections[agents] ?? undefined,
		autoResolveConflicts: state.autoResolveConflicts,
		useSummaryName: state.useSummaryName,
		maxConcurrentAgents: state.maxConcurrentAgents,
		maxVerificationRepairs: state.maxVerificationRepairs,
		minimalFanoutHeader: state.minimalFanoutHeader,
		decision: {
			enabled: state.decision.enabled,
			model: state.decision.model,
			tierRosters: state.decision.tierRosters,
		},
	};
}

export function stateOfSettingsDraft(draft: SettingsDraft, agents: number, previous: SettingsDialogState): SettingsDialogState {
	return {
		selections: [
			...Array.from({ length: agents }, (_, index) => draft.agents[index]?.model),
			draft.cheap,
		],
		slotThinking: [
			...Array.from({ length: agents }, (_, index) => draft.agents[index]?.thinking),
			undefined,
		],
		autoResolveConflicts: draft.autoResolveConflicts,
		useSummaryName: draft.useSummaryName,
		maxConcurrentAgents: draft.maxConcurrentAgents,
		maxVerificationRepairs: draft.maxVerificationRepairs,
		minimalFanoutHeader: draft.minimalFanoutHeader,
		rosters: previous.rosters,
		decision: {
			...previous.decision,
			enabled: draft.decision.enabled,
			model: draft.decision.model,
			tierRosters: draft.decision.tierRosters,
		},
	};
}

/** Generated roster manager, matching `showRosterManager`'s contract. */
export async function openRosterManagerDialog(
	ctx: ExtensionContext,
	models: Model[],
	rosters: readonly PlanRoster[],
): Promise<PlanRoster[] | undefined> {
	try {
		const result = await showOpenTuiDialog<DraftRoster[]>(
			ctx,
			(done) => createElement(RosterManager, {
				width: dialogWidth(MOA_ROSTER_DIALOG_SIZE),
				models,
				rosters: toDialogRosters(rosters),
				onChange: () => {},
				onDone: done,
			}),
			{ title: "MoA Fusion: Agent rosters", width: MOA_ROSTER_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: [] },
		);
		return fromDialogRosters(result);
	} catch (error) {
		reportDialogFailure(ctx, "Roster manager", error);
		return undefined;
	}
}

/** Generated settings dialog (with nested roster manager), matching `showMoaSetup`'s visible surface. */
export async function openMoaSettingsDialog(
	ctx: ExtensionContext,
	models: Model[],
	state: SettingsDialogState,
	title: string,
): Promise<SettingsDialogState | undefined> {
	const agents = state.selections.length - 1;
	const ROSTERS = Symbol("rosters");
	try {
		let current = state;
		for (;;) {
			const result = await showOpenTuiDialog<SettingsDraft | typeof ROSTERS | undefined>(
				ctx,
				(done) => createElement(MoaSettings, {
					width: dialogWidth(MOA_SETTINGS_DIALOG_SIZE),
					models,
					settings: settingsDraftOf(current, agents),
					onSave: (draft: SettingsDraft) => done(draft),
					onCancel: () => done(undefined),
					onRosters: () => done(ROSTERS),
				}),
				{ title, width: MOA_SETTINGS_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
			);
			if (result === undefined) return undefined;
			if (result === ROSTERS) {
				const nextRosters = await openRosterManagerDialog(ctx, models, current.rosters);
				if (nextRosters === undefined) return { ...current };
				current = { ...current, rosters: nextRosters };
				continue;
			}
			return stateOfSettingsDraft(result, agents, current);
		}
	} catch (error) {
		reportDialogFailure(ctx, "MoA settings", error);
		return undefined;
	}
}

// ── Pre-flight ───────────────────────────────────────────────────────────────

export function moaPickOf(result: MoaPick | undefined): {
	mode: "single" } | { mode: "moa"; proposers: ModelRef[]; synthesizer: ModelRef; implementer: ModelRef; verifier: ModelRef; proposerThinking: (ThinkingLevel | undefined)[]; synthesizerThinking: ThinkingLevel | undefined; implementerThinking: ThinkingLevel | undefined; verifierThinking: ThinkingLevel | undefined; thinkingSelections: Record<string, ThinkingLevel> } | undefined {
	if (!result) return undefined;
	if (result.mode === "single") return { mode: "single" };
	const slots = result.slots;
	const proposers: ModelRef[] = [];
	const proposerThinking: (ThinkingLevel | undefined)[] = [];
	const thinkingSelections: Record<string, ThinkingLevel> = {};
	for (let i = 0; i < 5; i++) {
		const slot = slots[i];
		if (slot?.ref) {
			proposers.push(slot.ref);
			proposerThinking.push(slot.thinking);
			if (slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
		}
	}
	const synthesizer = slots[5]?.ref;
	const implementer = slots[6]?.ref;
	const verifier = slots[7]?.ref;
	if (!synthesizer || !implementer || !verifier) return undefined;
	for (const slot of [slots[5], slots[6], slots[7]]) {
		if (slot?.ref && slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
	}
	return {
		mode: "moa",
		proposers,
		synthesizer,
		implementer,
		verifier,
		proposerThinking,
		synthesizerThinking: slots[5]?.thinking,
		implementerThinking: slots[6]?.thinking,
		verifierThinking: slots[7]?.thinking,
		thinkingSelections,
	};
}

/** Generated pre-flight, matching `showMoaModelPicker`'s contract. */
export async function openMoaPreflightDialog(
	ctx: ExtensionContext,
	models: Model[],
	rosters: readonly PlanRoster[],
	suggestionNote?: string,
	suggestedRoster?: string,
): Promise<ReturnType<typeof moaPickOf>> {
	const complete = rosters.filter((roster) => roster.synthesizer && roster.implementer && roster.verifier);
	try {
		const result = await showOpenTuiDialog<MoaPick | undefined>(
			ctx,
			(done) => createElement(MoaPreflight, {
				width: dialogWidth(MOA_PREFLIGHT_DIALOG_SIZE),
				models,
				rosters: complete.map((roster) => ({
					name: roster.name,
					proposers: roster.proposers.map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
					synthesizer: { ref: roster.synthesizer!.ref, thinking: roster.synthesizer!.thinking },
					implementer: { ref: roster.implementer!.ref, thinking: roster.implementer!.thinking },
					verifier: { ref: roster.verifier!.ref, thinking: roster.verifier!.thinking },
				})),
				...(suggestionNote !== undefined ? { suggestionNote } : {}),
				...(suggestedRoster !== undefined ? { suggestedRoster } : {}),
				onDone: done,
			}),
			{ title: "MoA pre-flight", width: MOA_PREFLIGHT_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return moaPickOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "MoA pre-flight", error);
		return undefined;
	}
}

// ── Table snapshot (view-only; not wired into the transcript) ────────────────

/** Generated fan-out table as a frozen snapshot overlay. */
export async function openMoaTableDialog(
	ctx: ExtensionContext,
	planName: string,
	run: { rows: unknown[]; spin: number; previewVisible: boolean; phaseModels: Record<string, unknown>; activePhase?: string },
): Promise<void> {
	try {
		await showOpenTuiDialog<void>(
			ctx,
			(done) => {
				const fixture = createElement(MoaTable, {
					run: run as never,
					width: dialogWidth(MOA_TABLE_DIALOG_SIZE),
					planName,
					height: MOA_TABLE_DIALOG_SIZE.rows,
					frozen: true,
				});
				void done;
				return fixture;
			},
			{ title: planName, width: MOA_TABLE_DIALOG_SIZE.columns, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "MoA table", error);
	}
}

// ── Working card (presentational; transient wait semantics stay hand-written) ─

/** The generated working card's size, for thresholds and tests. */
export const MOA_WORKING_DIALOG_WIDTH = MOA_WORKING_DIALOG_SIZE.columns;

export { WorkingOverlay };
