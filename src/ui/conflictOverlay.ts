/**
 * Conflict review — confirms/overrides synthesizer-flagged tradeoffs.
 *
 * Between MoA synthesis and the plan-approval gate, the synthesizer emits a
 * `## Conflicts` section for every substantive disagreement between proposer
 * plans (see agents/moa-synthesizer.md). The generated `ConflictReview` dialog
 * presents each conflict as one tab: the synthesizer's recommendation (labeled
 * "(Recommended)"), the other proposers' alternatives (blinded `Proposer N`
 * attribution), and a trailing "Chat about this" option that takes free-form
 * clarifying text.
 *
 * When the decision classifier has rated some conflicts as details, those
 * arrive as `autoReconciled`: they get no tab, their recommended option is
 * already in the answers (kind `auto`), and the Submit tab lists them under
 * an auto-reconciled heading so nothing is accepted invisibly.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { autoReconciledAnswers } from "../decision/materiality.ts";
import type { Conflict, ConflictAnswer } from "../moa/conflicts.ts";
import { openConflictReviewDialog } from "./moa-dialogs.ts";

export interface ConflictReviewResult {
	cancelled: boolean;
	answers: Map<string, ConflictAnswer>;
}

export interface ConflictReviewOptions {
	/** Conflicts the decision classifier rated as details: no tab, recommended option pre-answered as `auto`. */
	autoReconciled?: Conflict[];
}

/**
 * Show the conflict review for the conflicts that need the user. Resolves when
 * the user submits or cancels (Esc); the answers include an `auto` entry for
 * every auto-reconciled conflict that had a recommendation.
 */
export async function showConflictReview(
	ctx: ExtensionContext,
	conflicts: Conflict[],
	options: ConflictReviewOptions = {},
): Promise<ConflictReviewResult> {
	const autoReconciled = options.autoReconciled ?? [];
	if (ctx.mode !== "tui" || conflicts.length === 0) {
		return { cancelled: false, answers: autoReconciledAnswers(autoReconciled) };
	}
	const reviewed = await openConflictReviewDialog(ctx, conflicts, autoReconciled);
	if (!reviewed) return { cancelled: true, answers: new Map() };
	return { cancelled: reviewed.cancelled, answers: new Map([...autoReconciledAnswers(autoReconciled), ...reviewed.answers]) };
}
