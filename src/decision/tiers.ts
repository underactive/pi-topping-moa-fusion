/**
 * Plan-request tiers for the decision classifier.
 *
 * The four tiers are routesense's Jev tiers (SIMPLE / MEDIUM / COMPLEX /
 * REASONING) so a user who already tuned routesense recognises them, but the
 * rubric is phrased for what MoA classifies: a request to *plan* an
 * implementation, rated by how much independent proposal and reconciliation
 * work that implementation deserves. The tier only chooses which saved roster
 * pre-fills the pre-flight; the user still sees and can change every slot.
 *
 * Pure module — the question, its rubric and the state the classifier reads.
 * Nothing here touches a registry, so tests need none.
 */

import type { ClassifierContext, JsonObject } from "@earendil-works/pi-ai";

export const TIERS = ["SIMPLE", "MEDIUM", "COMPLEX", "REASONING"] as const;
export type Tier = (typeof TIERS)[number];

export function isTier(value: unknown): value is Tier {
	return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/** The classifier question key the tier answer is read from. */
export const TIER_QUESTION = "tier";

/** The state key the plan request is sent under. */
export const PLAN_REQUEST_KEY = "plan_request";

/** Longest plan request sent to the classifier; the rest is cut, never summarized. */
export const MAX_PLAN_REQUEST_CHARS = 8000;

/**
 * Tier criteria in the spirit of routesense's engineering rubric, calibrated
 * for plan requests: routine feature work is MEDIUM, and REASONING is reserved
 * for requests whose plan is mostly judgment.
 */
export const TIER_CRITERIA: Record<Tier, string> = {
	SIMPLE:
		"A small, well-understood change with one obvious approach: a one-line or single-file edit, a rename, "
		+ "a typo or formatting fix, a config or dependency bump, a copy change, or a question that a short read "
		+ "of the code answers. Independent proposals would all say the same thing.",
	MEDIUM:
		"Routine engineering work with a clear target: implementing a well-specified feature or script, "
		+ "localized edits across a few files, standard debugging from a clear error, adding tests, a refactor "
		+ "with a known shape, build or toolchain changes. Approaches may differ in detail but not in architecture.",
	COMPLEX:
		"Coupled work that needs a real causal or architectural model before it can be planned: changes that "
		+ "cross subsystems or layers, root-causing a bug in semantics rather than syntax, concurrency, "
		+ "performance or data-migration work, non-trivial algorithms, or specialized domain depth. Proposers "
		+ "are likely to disagree on where the change belongs.",
	REASONING:
		"Deliberation rather than applying a known procedure: committing to a design, technology or data-model "
		+ "decision with conflicting trade-offs, subtle correctness or security arguments, work whose scope is "
		+ "itself in question, or anything where the cheapest-looking answer is probably wrong. The plan is "
		+ "mostly judgment.",
};

export const TIER_INSTRUCTIONS =
	"Classify how much planning effort the software-engineering request in `plan_request` deserves. It is a "
	+ "request to plan an implementation, not to perform it. Rate the implementation the request asks for, not "
	+ "its wording: step-by-step framing, politeness, or length do not raise the tier, and a short request can "
	+ "still be hard. Choose the cheapest tier whose capability is adequate.";

export function tierQuestions(): ClassifierContext["questions"] {
	return {
		[TIER_QUESTION]: { type: "choice", instructions: TIER_INSTRUCTIONS, criteria: { ...TIER_CRITERIA } },
	};
}

export function planTierState(prompt: string): ClassifierContext["state"] {
	const state: JsonObject = {
		[PLAN_REQUEST_KEY]: prompt.length <= MAX_PLAN_REQUEST_CHARS ? prompt : prompt.slice(0, MAX_PLAN_REQUEST_CHARS),
	};
	return state;
}

/** The whole classifier call for one plan request: its clipped text and the single tier question. */
export function planTierContext(prompt: string): ClassifierContext {
	return { state: planTierState(prompt), questions: tierQuestions() };
}
