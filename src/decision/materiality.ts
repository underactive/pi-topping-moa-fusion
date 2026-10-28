/**
 * Conflict materiality: which synthesizer-surfaced disagreements are decisions
 * the user should make, and which are details that can take the synthesizer's
 * recommendation without asking.
 *
 * One classifier call judges every conflict of a synthesis round at once: the
 * parsed conflicts ride in `state.conflicts`, and one `choice` question per
 * conflict asks `material` or `detail`. Reading the answers back is
 * conservative by construction — an absent, malformed or unexpected answer
 * reads as material, and a conflict with no recommended option is always
 * material because there is nothing to auto-accept — so the user stays in the
 * loop whenever the classifier did not clearly say otherwise.
 *
 * Pure module: the question, its rubric, the state built from parsed
 * conflicts, and the reader that maps answers back to conflict ids.
 */

import type { ClassifierContext, JsonObject } from "@earendil-works/pi-ai";
import { type Answers, choiceAnswer } from "@underactive/pi-topping-primitives/classifier";
import { CHAT_VALUE, type Conflict, type ConflictAnswer, type ConflictOption } from "../moa/conflicts.ts";

export const MATERIALITIES = ["material", "detail"] as const;
export type Materiality = (typeof MATERIALITIES)[number];

/** Longest plan request sent alongside the conflicts, for context only. */
const MAX_PLAN_REQUEST_CHARS = 2000;
const RECOMMENDED_SUFFIX = /\s*\(Recommended\)\s*$/;

/**
 * What makes a disagreement material, seeded from the handoff's starting list —
 * conflicting file changes, technology choices and sequencing — plus the
 * consequences a reviewer would not want decided for them.
 */
export const MATERIALITY_CRITERIA: Record<Materiality, string> = {
	material:
		"The options lead to different outcomes a reviewer would want to decide: a different technology, library "
		+ "or framework; a different set of files, modules or services to change; a different data model, schema, "
		+ "public interface or API shape; a different sequencing, migration or rollout order; or a security, "
		+ "privacy, compatibility, cost or performance consequence. Also material when the recommendation is "
		+ "weakly supported or the alternatives are a genuine fork in approach.",
	detail:
		"The options reach the same outcome by equivalent means and either is acceptable: naming, wording, "
		+ "formatting or file layout within the same module; how tests are organized; a minor refactor one "
		+ "proposer happened to include; an implementation mechanism with no user-visible, architectural or "
		+ "operational difference. The recommendation is well supported and reversing it later would be cheap.",
};

export function materialityQuestionKey(index: number): string {
	return `conflict_${index}`;
}

export function materialityInstructions(index: number, label: string): string {
	return `Judge conflict ${index} (\`${label}\`) in \`conflicts\`: is the choice between its recommended option and `
		+ "its alternatives a material decision the user should make, or a detail that can take the recommended "
		+ "option without asking? Judge the consequences of the choice, not the length or confidence of the "
		+ "descriptions.";
}

/** One `choice` question per conflict, keyed by position so the reader can map answers back. */
export function materialityQuestions(conflicts: readonly Conflict[]): ClassifierContext["questions"] {
	const questions: ClassifierContext["questions"] = {};
	conflicts.forEach((conflict, index) => {
		questions[materialityQuestionKey(index)] = {
			type: "choice",
			instructions: materialityInstructions(index, conflict.label),
			criteria: { ...MATERIALITY_CRITERIA },
		};
	});
	return questions;
}

/** The synthesizer's pick for a conflict, if it surfaced one. */
export function recommendedOption(conflict: Conflict): ConflictOption | undefined {
	return conflict.options.find((option) => option.recommended && option.value !== CHAT_VALUE);
}

/** The outcome text of an option as the user reads it, without the overlay's "(Recommended)" tag. */
export function optionOutcome(option: ConflictOption): string {
	return option.label.replace(RECOMMENDED_SUFFIX, "");
}

/** Every conflict as the classifier sees it: the decision, the recommended pick and the blinded alternatives. */
export function materialityState(conflicts: readonly Conflict[], planRequest?: string): ClassifierContext["state"] {
	const state: JsonObject = {
		conflicts: conflicts.map((conflict, index) => {
			const recommended = recommendedOption(conflict);
			const alternatives = conflict.options.filter((option) => !option.recommended && option.value !== CHAT_VALUE);
			const entry: JsonObject = {
				index,
				label: conflict.label,
				decision: conflict.prompt,
				recommended: recommended
					? { outcome: optionOutcome(recommended), details: recommended.description }
					: null,
				alternatives: alternatives.map((option) => ({
					proposer: option.proposerLabel ?? "",
					outcome: optionOutcome(option),
					details: option.description,
				})),
			};
			return entry;
		}),
	};
	if (planRequest) {
		state.plan_request = planRequest.length <= MAX_PLAN_REQUEST_CHARS
			? planRequest
			: planRequest.slice(0, MAX_PLAN_REQUEST_CHARS);
	}
	return state;
}

/** The whole classifier call for one synthesis round's conflicts. */
export function materialityContext(conflicts: readonly Conflict[], planRequest?: string): ClassifierContext {
	return { state: materialityState(conflicts, planRequest), questions: materialityQuestions(conflicts) };
}

/** Map every conflict id to its materiality; an absent or malformed answer reads as material. */
export function readMateriality(answers: Answers, conflicts: readonly Conflict[]): Map<string, Materiality> {
	const result = new Map<string, Materiality>();
	conflicts.forEach((conflict, index) => {
		const answer = choiceAnswer(answers, materialityQuestionKey(index));
		result.set(conflict.id, answer?.choice === "detail" ? "detail" : "material");
	});
	return result;
}

/** The answers auto-reconciled conflicts carry: the recommended option, marked as never reviewed by the user. */
export function autoReconciledAnswers(conflicts: readonly Conflict[]): Map<string, ConflictAnswer> {
	const answers = new Map<string, ConflictAnswer>();
	for (const conflict of conflicts) {
		const recommended = recommendedOption(conflict);
		if (recommended) answers.set(conflict.id, { optionValue: recommended.value, kind: "auto" });
	}
	return answers;
}

/**
 * Split a round's conflicts into the ones that need the user and the ones that
 * take the recommendation. Without a verdict every conflict is material, and a
 * conflict with no recommended option is material whatever the verdict says.
 */
export function partitionConflicts(
	conflicts: readonly Conflict[],
	materiality: ReadonlyMap<string, Materiality> | undefined,
): { material: Conflict[]; detail: Conflict[] } {
	const material: Conflict[] = [];
	const detail: Conflict[] = [];
	for (const conflict of conflicts) {
		const isDetail = materiality?.get(conflict.id) === "detail" && recommendedOption(conflict) !== undefined;
		(isDetail ? detail : material).push(conflict);
	}
	return { material, detail };
}
