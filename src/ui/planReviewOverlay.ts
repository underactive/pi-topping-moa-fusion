/**
 * Plan review — the generated `PlanReview` dialog over a plan, a saved plan or a
 * planning brief: approve, keep planning, edit, or (when allowed) chat. A MoA
 * plan brings its proposer plans and verdicts along; the number keys and `v`
 * open them. Approving a named plan also writes it to the repo's plan file.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MfPlanInfo, PlanReviewDecision } from "../moa/planInfo.ts";
import { saveRepoPlanFile } from "../planning/planFile.ts";
import { openPlanReviewDialog, type PlanReviewDialogLabels } from "./moa-dialogs.ts";

export interface PlanReviewLabels {
	/** The dialog title in place of "Proposed Plan". */
	title?: string;
	/** The header line when no synthesizer wrote the text. */
	header?: string;
	/** What approving does, e.g. "approve & save"; also the Approve button's label. */
	approveHint?: string;
	keepHint?: string;
	chatHint?: string;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The dialog's wording from the call site's labels: hints become button labels. */
export function planReviewDialogLabels(labels: PlanReviewLabels | undefined): PlanReviewDialogLabels | undefined {
	if (!labels) return undefined;
	return {
		...(labels.title !== undefined ? { title: labels.title } : {}),
		...(labels.header !== undefined ? { header: labels.header } : {}),
		...(labels.approveHint !== undefined ? { approve: capitalize(labels.approveHint) } : {}),
		...(labels.keepHint !== undefined ? { keep: capitalize(labels.keepHint) } : {}),
		...(labels.chatHint !== undefined ? { chat: capitalize(labels.chatHint) } : {}),
	};
}

/**
 * Review `planMarkdown`. Resolves with the decision; a closed or failed dialog keeps planning.
 * Outside TUI mode there is no overlay surface, so the plan is kept as it is.
 */
export async function showPlanReview(
	ctx: ExtensionContext,
	planMarkdown: string,
	moaInfo?: MfPlanInfo,
	planName?: string,
	allowChat = false,
	labels?: PlanReviewLabels,
): Promise<PlanReviewDecision> {
	if (ctx.mode !== "tui") return "keep";
	const decision = (await openPlanReviewDialog(ctx, planMarkdown, moaInfo, planName, allowChat, planReviewDialogLabels(labels))) ?? "keep";
	if (decision === "approve" && planName) {
		try {
			saveRepoPlanFile(planMarkdown, ctx.cwd, planName, "plan");
		} catch {
			// Don't block approval if the repo save fails.
		}
	}
	return decision;
}
