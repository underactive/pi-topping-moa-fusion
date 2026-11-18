/**
 * `/mf-opinion` model slots: the generated `ModelSlots` dialog with one to five
 * opinion slots. Every slot starts at `(none)`; the saved opinion models and the
 * active model only highlight a slot's picker when it opens.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadMoaConfig } from "../config/settings.ts";
import type { ModelRef, ThinkingLevel } from "../shared/modelRefs.ts";
import { slotHighlights } from "./debateModelPicker.ts";
import { openOpinionSlotsDialog, toDialogModels } from "./moa-dialogs.ts";
import { getAvailableModelRefs, moaDefaultLevelFor } from "./moaModelPicker.ts";

export const MAX_OPINION_MODELS = 5;
export const MIN_OPINION_MODELS = 1;

export interface OpinionPickerResult {
	models: ModelRef[];
	thinking: (ThinkingLevel | undefined)[];
	thinkingSelections: Record<string, ThinkingLevel>;
}

export async function showOpinionModelPicker(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
): Promise<OpinionPickerResult | undefined> {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;
	const available = getAvailableModelRefs(ctx);
	if (available.length === 0) return undefined;

	const saved = loadMoaConfig();
	const current = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	const picked = await openOpinionSlotsDialog(ctx, toDialogModels(ctx, available), {
		highlights: slotHighlights(saved.opinionModels, current, MAX_OPINION_MODELS),
		defaultLevelFor: moaDefaultLevelFor(saved, currentThinking),
	});
	if (!picked) return undefined;
	return { models: picked.models, thinking: picked.thinking, thinkingSelections: picked.thinkingSelections };
}
