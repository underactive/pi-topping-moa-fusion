import * as fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { stripSynthSections } from "../moa/verdicts.ts";
import { listApprovedRepoPlans } from "./planFile.ts";
import { showPlanReview } from "../ui/planReviewOverlay.ts";
import { selectPrompt } from "../ui/selectPrompt.ts";

export type WhileWaitingForUser = <T>(task: () => Promise<T>) => Promise<T>;

export interface ReviewedSavedPlan {
	plan: string;
	slug: string;
	fullPath: string;
}

/** Select a saved approved plan and require explicit content review before returning it. */
export async function chooseAndReviewSavedPlan(
	ctx: ExtensionContext,
	whileWaitingForUser: WhileWaitingForUser,
	options: { notApprovedNotice: string },
): Promise<ReviewedSavedPlan | undefined> {
	const planFiles = listApprovedRepoPlans(ctx.cwd);
	if (planFiles.length === 0) {
		ctx.ui.notify("No approved plan found — run /mf-plan first.", "warning");
		return undefined;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify("No in-session approved plan found — run /mf-plan in an interactive session first.", "warning");
		return undefined;
	}

	const selectedSlug = await selectPrompt(ctx, "Select plan found on disk to review:", planFiles.map((file) => file.slug), {
		escNote: "Esc closes the list; no plan is reviewed.",
		cancelHint: "Close the list; no plan is reviewed.",
	});
	if (!selectedSlug) return undefined;
	const chosenFile = planFiles.find((file) => file.slug === selectedSlug);
	if (!chosenFile) {
		ctx.ui.notify("Selected plan could not be resolved.", "error");
		return undefined;
	}

	let diskPlan: string;
	try {
		diskPlan = fs.readFileSync(chosenFile.fullPath, "utf8");
	} catch {
		ctx.ui.notify(`Failed to read plan from ${chosenFile.fullPath}.`, "error");
		return undefined;
	}

	let approved = false;
	if (ctx.mode === "tui") {
		while (true) {
			const decision = await whileWaitingForUser(() => showPlanReview(ctx, diskPlan, undefined, chosenFile.slug, false));
			if (decision === "edit") {
				const edited = await ctx.ui.editor("Edit Plan", diskPlan);
				if (edited?.trim()) diskPlan = stripSynthSections(edited.trim());
				continue;
			}
			approved = decision === "approve";
			break;
		}
	} else {
		approved = await ctx.ui.confirm(
			`Approve plan found on disk: ${chosenFile.slug}?`,
			`This plan was found in .pi/mf-plan/ and may not have been written in this session. Review before approving:\n\n${diskPlan}`,
		);
	}

	if (!approved) {
		ctx.ui.notify(options.notApprovedNotice, "warning");
		return undefined;
	}
	return { plan: diskPlan, slug: chosenFile.slug, fullPath: chosenFile.fullPath };
}
