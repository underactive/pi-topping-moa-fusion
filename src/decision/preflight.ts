/**
 * Pre-flight roster sizing: classify the submitted plan request into a tier
 * and look up the roster the user mapped to it. The result only pre-fills the
 * MoA Fusion Pre-flight overview — the user still sees every slot and can
 * change or clear any of them before starting the fan-out.
 *
 * The classification runs behind the working overlay with Esc as a skip, and
 * is bounded by the configured timeout and the shared circuit breaker, so a
 * slow or dead classifier delays the pre-flight by at most one timeout and
 * then not at all until the cooldown ends. No verdict, no credentialed
 * classifier, or the feature being off all mean the pre-flight opens exactly
 * as it does without the classifier.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTierRoster, type PlanRoster } from "../config/rosters.ts";
import { loadMoaConfig, type MoaConfig } from "../config/settings.ts";
import { withWorkingOverlay } from "../ui/workingOverlay.ts";
import { classifyPlanTier, decisionGate, type DecisionGate, type TierVerdict } from "./classify.ts";
import type { Tier } from "./tiers.ts";

export interface RosterSuggestion {
	tier: Tier;
	/** The classifier's confidence in `tier`, within [0, 1]. */
	confidence: number;
	/** `provider/model-id` of the classifier that answered. */
	model: string;
	/** The roster mapped to `tier`, when the user mapped one and it still exists. */
	roster?: PlanRoster;
}

/** Copy for the classification wait; skipping it opens the pre-flight unchanged. */
export function rosterSizingOverlay() {
	return {
		title: "Sizing the roster",
		detail: "classifying your plan request",
		note: "Skipping opens the pre-flight unchanged.",
		skipLabel: "Skip sizing",
		skip: (): TierVerdict | undefined => undefined,
	};
}

/** A tier verdict and the roster it maps to, or undefined whenever the pre-flight should open unchanged. */
export async function suggestPreflightRoster(
	ctx: ExtensionContext,
	prompt: string,
	config: MoaConfig = loadMoaConfig(),
	gate: DecisionGate = decisionGate,
): Promise<RosterSuggestion | undefined> {
	if (!config.decision.enabled) return undefined;
	const verdict = await withWorkingOverlay(
		ctx,
		rosterSizingOverlay(),
		(signal) => classifyPlanTier({ registry: ctx.modelRegistry, config: config.decision, signal }, prompt, gate),
	);
	if (!verdict) return undefined;
	return {
		tier: verdict.tier,
		confidence: verdict.confidence,
		model: verdict.model,
		roster: resolveTierRoster(verdict.tier, config.decision.tierRosters, config.rosters),
	};
}

/** One-line note for the pre-flight overview describing what the classifier decided. */
export function suggestionNote(suggestion: RosterSuggestion, skippedSlots: readonly string[] = []): string {
	const confidence = `${Math.round(suggestion.confidence * 100)}%`;
	const verdict = `classifier rated this request ${suggestion.tier} (${confidence})`;
	if (!suggestion.roster) return `${verdict} · no roster is mapped to ${suggestion.tier} in /mf-plan-settings`;
	const skipped = skippedSlots.length > 0 ? ` · skipped ${skippedSlots.join(", ")} — model not available` : "";
	return `Pre-filled roster ${suggestion.roster.name}: ${verdict}${skipped}`;
}
