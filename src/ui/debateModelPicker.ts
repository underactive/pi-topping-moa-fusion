/**
 * `/mf-debate` model slots: the generated `ModelSlots` dialog with two to five
 * debater slots and a Rounds row adjusted with ←/→. Every slot starts at
 * `(none)`; the saved debaters and the active model only highlight a slot's
 * picker when it opens.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadMoaConfig } from "../config/settings.ts";
import type { ModelRef, ThinkingLevel } from "../shared/modelRefs.ts";
import { openDebateSlotsDialog, toDialogModels, type SlotHighlight } from "./moa-dialogs.ts";
import { getAvailableModelRefs, moaDefaultLevelFor } from "./moaModelPicker.ts";

export const MAX_DEBATE_MODELS = 5;
export const MIN_DEBATE_MODELS = 2;
export const MIN_DEBATE_ROUNDS = 2;
export const MAX_DEBATE_ROUNDS = 5;

export interface DebatePickerResult {
	models: ModelRef[];
	thinking: (ThinkingLevel | undefined)[];
	thinkingSelections: Record<string, ThinkingLevel>;
	rounds: number;
}

/** What each empty slot's picker highlights first: the saved model for that slot, else the active model, else the first saved. */
export function slotHighlights(saved: readonly ModelRef[], current: ModelRef | undefined, count: number): SlotHighlight[] {
	const fallback = current ?? saved[0];
	return Array.from({ length: count }, (_, index) => {
		const ref = saved[index] ?? fallback;
		return ref ? { ref } : undefined;
	});
}

export async function showDebateModelPicker(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
): Promise<DebatePickerResult | undefined> {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;
	const available = getAvailableModelRefs(ctx);
	if (available.length === 0) return undefined;

	const saved = loadMoaConfig();
	const current = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	const rounds = Math.min(MAX_DEBATE_ROUNDS, Math.max(MIN_DEBATE_ROUNDS, saved.debateRounds));
	const picked = await openDebateSlotsDialog(ctx, toDialogModels(ctx, available), { value: rounds, min: MIN_DEBATE_ROUNDS, max: MAX_DEBATE_ROUNDS }, {
		highlights: slotHighlights(saved.debateModels, current, MAX_DEBATE_MODELS),
		defaultLevelFor: moaDefaultLevelFor(saved, currentThinking),
	});
	if (!picked) return undefined;
	return { models: picked.models, thinking: picked.thinking, thinkingSelections: picked.thinkingSelections, rounds: picked.rounds ?? rounds };
}
