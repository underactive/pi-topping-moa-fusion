import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { registryLevelOptions, TwoPaneModelThinking } from "@underactive/pi-topping-primitives/models";
import { defaultThinkingForModel, type MoaConfig } from "../config/settings.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import { SELECTOR_POINTER } from "./chrome.ts";

export type { TwoPaneModelThinking } from "@underactive/pi-topping-primitives/models";

/** Keep MoA's registry fallback and saved/current thinking policy in the host. */
export function createMoaModelPicker(
	tui: TUI,
	theme: Theme,
	refs: ModelRef[],
	config: MoaConfig,
	currentThinking: ThinkingLevel,
	ctx: ExtensionContext,
): TwoPaneModelThinking {
	// Filter edits rebuild the level list for the same model: keep the user's
	// level then, and apply the saved/current default only when the model changes.
	let lastKey: string | undefined;
	return new TwoPaneModelThinking({
		theme,
		refs,
		levelOptions: registryLevelOptions(ctx.modelRegistry, { fallback: ["off"] }),
		preferredLevel: (ref, options, previous) => {
			const key = modelRefLabel(ref);
			const keep = key === lastKey && previous !== undefined && options.includes(previous);
			lastKey = key;
			return keep ? previous : defaultThinkingForModel(key, config, currentThinking, options);
		},
		requestRender: () => tui.requestRender(),
		marker: SELECTOR_POINTER,
	});
}
