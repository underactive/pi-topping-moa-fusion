import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { MoaConfig } from "../config/settings.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import type { ImplementationHandoff } from "./implementationRetry.ts";

export type VerifierCandidateSource = "handoff-verifier" | "configured-verifier" | "synthesizer" | "implementer" | "session" | "manual";

export interface VerifierCandidate {
	ref: ModelRef;
	thinking: ThinkingLevel | undefined;
	source: VerifierCandidateSource;
	selfCheck: boolean;
}

/** Build the ordered, de-duplicated verifier chain from most independent to self-check. */
export function buildVerifierChain(input: {
	handoff: ImplementationHandoff;
	config: Pick<MoaConfig, "verifier" | "synthesizer" | "thinkingOverrides">;
	sessionModel: ModelRef | undefined;
}): VerifierCandidate[] {
	const { handoff, config, sessionModel } = input;
	const raw: { ref: ModelRef | undefined; source: VerifierCandidateSource }[] = [
		{ ref: handoff.verifier, source: "handoff-verifier" },
		{ ref: config.verifier, source: "configured-verifier" },
		{ ref: config.synthesizer, source: "synthesizer" },
		{ ref: handoff.model, source: "implementer" },
		{ ref: sessionModel, source: "session" },
	];
	const unique: { ref: ModelRef; source: VerifierCandidateSource }[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item.ref) continue;
		const label = modelRefLabel(item.ref);
		if (seen.has(label)) continue;
		seen.add(label);
		unique.push({ ref: item.ref, source: item.source });
	}

	const implementerLabel = handoff.model ? modelRefLabel(handoff.model) : undefined;
	const sessionLabel = sessionModel ? modelRefLabel(sessionModel) : undefined;
	return unique.map((candidate, index) => {
		const label = modelRefLabel(candidate.ref);
		const thinking = index === 0
			? handoff.verifierThinking
			: candidate.source === "implementer"
				? handoff.thinking
				: config.thinkingOverrides[label] ?? handoff.verifierThinking;
		return {
			...candidate,
			thinking,
			selfCheck: label === implementerLabel || label === sessionLabel,
		};
	});
}

/** True only when the registry positively knows this model has no credentials. */
export function isKnownUnavailable(ctx: ExtensionContext, ref: ModelRef): boolean {
	try {
		const model = ctx.modelRegistry.find(ref.provider, ref.id);
		return model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model) === false;
	} catch {
		return false;
	}
}
