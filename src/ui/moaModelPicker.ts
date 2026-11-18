/**
 * MoA model-select: the generated `MoaPreflight` dialog, shown right after the
 * plan-prompt editor closes.
 *
 * Screen 0 is the mode chooser ("Single model" vs "Mixture of Agents Fusion").
 * Choosing "Single model" resolves immediately with `{ mode: "single" }`.
 * Choosing "Mixture of Agents" opens the overview ("MoA Fusion Pre-flight") with
 * the eight slots — five proposers plus synthesizer, implementer, and verifier —
 * starting unassigned at `(none)`, plus a Load Roster row that applies a saved
 * roster to every slot wholesale, and a Start fan-out action. Enter on a slot
 * opens its two-pane model/thinking picker; confirming writes only that slot
 * and returns to the overview, cancelling returns without changing it.
 * Backspace or Delete on a slot clears it back to `(none)`. Start fan-out stays
 * blocked until at least two proposer slots and all three required roles are
 * assigned, then it finishes the picker. Choosing every role up front means
 * approval applies the pre-chosen implementer with no second picker, and the
 * verifier is ready to judge the result once implementation settles.
 *
 * Esc from a slot picker returns to the overview without committing; Esc from
 * the overview returns to the mode chooser (assignments are preserved); Esc
 * from the mode chooser cancels the whole picker.
 *
 * Saved and current-model choices only seed a slot picker's initial highlight
 * while that slot is still empty — they never count as assignments, so
 * readiness always reflects explicit selections. The one exception is a
 * decision-classifier suggestion: when the classifier rated the plan request
 * and the user mapped that tier to a roster, the overview opens with that
 * roster already applied (and says so in a note), exactly as if the user had
 * loaded it — every slot stays editable and clearable.
 *
 * Models and thinking levels both come from the shared registry catalogue, so
 * a confirmed selection is usable by construction and nothing verifies it after
 * the picker closes. Whether a model actually answers is decided when it runs.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getModelCatalogue } from "@underactive/pi-topping-primitives/models";
import type { PlanRoster } from "../config/rosters.ts";
import { defaultThinkingForModel, loadMoaConfig, moaSettingsExist, type MoaConfig } from "../config/settings.ts";
import { suggestionNote, type RosterSuggestion } from "../decision/preflight.ts";
import { proposerDiversityWarning } from "../moa/panelDependence.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import {
	openModelThinkingPickerDialog,
	openMoaPreflightDialog,
	toDialogModels,
	type DefaultLevelFor,
	type SlotHighlight,
} from "./moa-dialogs.ts";

export const MAX_PROPOSERS = 5;
const MIN_PROPOSERS = 2;

export type MoaPickerResult =
	| { mode: "single" }
	| {
		mode: "moa";
		proposers: ModelRef[];
		synthesizer: ModelRef;
		implementer: ModelRef;
		verifier: ModelRef;
		proposerThinking: (ThinkingLevel | undefined)[];
		synthesizerThinking: ThinkingLevel | undefined;
		implementerThinking: ThinkingLevel | undefined;
		verifierThinking: ThinkingLevel | undefined;
		thinkingSelections: Record<string, ThinkingLevel>;
	};

/**
 * Selectable registry models for the MoA pickers and setup overlay. Every model
 * pi reports as available is offered — no locally maintained API allowlist
 * narrows this — so whether a model actually answers is still decided at run
 * time, not here.
 */
export function getAvailableModelRefs(ctx: ExtensionContext): ModelRef[] {
	return getModelCatalogue(ctx.modelRegistry).availableRefs();
}

const SLOT_TITLES = ["Proposer 1", "Proposer 2", "Proposer 3", "Proposer 4", "Proposer 5"];

/**
 * The picker's level for a model no level was picked for: the saved override for that model,
 * else the session's current level, else medium, else whatever the registry offers.
 */
export function moaDefaultLevelFor(config: MoaConfig, currentThinking: ThinkingLevel): DefaultLevelFor {
	return (ref, levels) => defaultThinkingForModel(modelRefLabel(ref), config, currentThinking, levels);
}

/**
 * What each empty pre-flight slot's picker highlights first: the saved configuration's slot
 * models when it holds a usable fan-out, else the active model everywhere. Never an assignment.
 */
export function preflightHighlights(saved: MoaConfig, current: ModelRef | undefined): SlotHighlight[] {
	const hasValidSaved = saved.proposers.length >= MIN_PROPOSERS
		&& saved.proposers.length <= MAX_PROPOSERS
		&& saved.synthesizer !== undefined;
	if (hasValidSaved) {
		const fill = current ?? saved.proposers[0]!;
		const slots = Array.from({ length: MAX_PROPOSERS + 3 }, () => fill);
		for (let i = 0; i < saved.proposers.length && i < MAX_PROPOSERS; i++) slots[i] = saved.proposers[i]!;
		slots[MAX_PROPOSERS] = saved.synthesizer!;
		slots[MAX_PROPOSERS + 1] = saved.implementer ?? fill;
		slots[MAX_PROPOSERS + 2] = saved.verifier ?? fill;
		return slots.map((ref) => ({ ref }));
	}
	return current ? Array.from({ length: MAX_PROPOSERS + 3 }, () => ({ ref: current })) : [];
}

/** The roster's slots whose model pi cannot run here, by slot title, for the pre-flight's note. */
export function skippedRosterSlots(roster: PlanRoster, available: readonly ModelRef[]): string[] {
	const labels = new Set(available.map(modelRefLabel));
	const skipped: string[] = [];
	roster.proposers.forEach((slot, index) => {
		if (!labels.has(modelRefLabel(slot.ref))) skipped.push(SLOT_TITLES[index] ?? `Proposer ${index + 1}`);
	});
	for (const [title, slot] of [["Synthesizer", roster.synthesizer], ["Implementer", roster.implementer], ["Verifier", roster.verifier]] as const) {
		if (slot && !labels.has(modelRefLabel(slot.ref))) skipped.push(title);
	}
	return skipped;
}

/**
 * Show the MoA model-select picker. In MoA mode it covers every role up front
 * — proposers, synthesizer, implementer, and verifier — so approval applies
 * the pre-picked implementer with no second picker. Returns `undefined` if the
 * user cancelled outright (Esc from the mode screen) — cancels and keeps the
 * current model without prompting. Returns `{ mode: "single" }` when the
 * user chose "Single model", which additionally opens the
 * implementing-model picker downstream, and when there is no UI to ask on.
 */
export async function showMoaModelPicker(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
	options: { suggestion?: RosterSuggestion } = {},
): Promise<MoaPickerResult | undefined> {
	if (!ctx.hasUI || ctx.mode !== "tui") return { mode: "single" };

	const available = getAvailableModelRefs(ctx);
	// No models to pick from — fall back silently to single-model behavior.
	if (available.length === 0) return { mode: "single" };

	const saved = loadMoaConfig();
	void moaSettingsExist;
	const current: ModelRef | undefined = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	const suggestion = options.suggestion;
	return openMoaPreflightDialog(ctx, toDialogModels(ctx, available), saved.rosters, {
		...(suggestion
			? { suggestionNote: suggestionNote(suggestion, suggestion.roster ? skippedRosterSlots(suggestion.roster, available) : []) }
			: {}),
		...(suggestion?.roster ? { suggestedRoster: suggestion.roster.name } : {}),
		diversityWarning: proposerDiversityWarning,
		highlights: preflightHighlights(saved, current),
		defaultLevelFor: moaDefaultLevelFor(saved, currentThinking),
	});
}

/**
 * Show a one-shot two-pane picker for one model + thinking level, shared by the
 * implementing-model prompt and the verifier switch. Defaults the highlight to
 * `defaultRef`/`defaultThinking` when given. Returns the chosen pair, or
 * `undefined` if the user cancelled or no UI is available (non-interactive mode).
 */
export async function showModelThinkingPicker(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
	title: string,
	defaultRef?: ModelRef,
	defaultThinking?: ThinkingLevel,
): Promise<{ ref: ModelRef; thinking: ThinkingLevel } | undefined> {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;

	const available = getAvailableModelRefs(ctx);
	if (available.length === 0) return undefined;

	const saved = loadMoaConfig();
	return openModelThinkingPickerDialog(ctx, toDialogModels(ctx, available), title, defaultRef, defaultThinking, moaDefaultLevelFor(saved, currentThinking));
}

/**
 * Show a one-shot picker for which model implements the approved MoA plan.
 * Defaults the highlighted selection to the saved implementing model, then the active model.
 * Returns the chosen model and thinking level, or `undefined` if the user cancelled or
 * no UI is available (non-interactive mode).
 */
export async function showImplementingModelPicker(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
	title = "Implementing model — choose a model and thinking level",
): Promise<{ ref: ModelRef; thinking: ThinkingLevel } | undefined> {
	if (!ctx.hasUI) return undefined;

	const saved = loadMoaConfig();
	const preferredRef = saved.implementer
		?? (ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined);

	return await showModelThinkingPicker(ctx, currentThinking, title, preferredRef);
}
