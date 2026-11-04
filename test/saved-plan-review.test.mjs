import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const { chooseAndReviewSavedPlan } = await import("../src/planning/savedPlanReview.ts");

const root = mkdtempSync(path.join(tmpdir(), "moa-saved-plan-review-"));
const planDir = path.join(root, ".pi", "mf-plan");
mkdirSync(planDir, { recursive: true });
const plan = "# Approved plan\n\n1. Keep the file contents visible for review.";
const fullPath = path.join(planDir, "saved-plan__plan.md");
writeFileSync(fullPath, plan, "utf8");
writeFileSync(path.join(planDir, "not-a-plan__spec.md"), "not selectable", "utf8");

try {
	const notices = [];
	const confirmations = [];
	let waitingCalls = 0;
	const ctx = {
		cwd: root,
		hasUI: true,
		mode: "print",
		ui: {
			select: async (title, options) => {
				assert.equal(title, "Select plan found on disk to review:");
				assert.deepEqual(options, ["saved-plan"]);
				return "saved-plan";
			},
			confirm: async (title, message) => {
				confirmations.push({ title, message });
				return true;
			},
			notify: (message, type) => notices.push({ message, type }),
		},
	};
	const reviewed = await chooseAndReviewSavedPlan(ctx, async (task) => {
		waitingCalls++;
		return task();
	}, { notApprovedNotice: "Plan was not approved." });
	assert.deepEqual(reviewed, { plan, slug: "saved-plan", fullPath });
	assert.equal(waitingCalls, 0, "non-TUI confirmation runs through the UI confirm contract");
	assert.equal(confirmations.length, 1);
	assert.match(confirmations[0].title, /saved-plan/);
	assert.match(confirmations[0].message, /may not have been written in this session/);
	assert.match(confirmations[0].message, /Keep the file contents visible for review/);

	const rejected = await chooseAndReviewSavedPlan({
		...ctx,
		ui: { ...ctx.ui, confirm: async () => false },
	}, async (task) => task(), { notApprovedNotice: "Plan was not approved." });
	assert.equal(rejected, undefined);
	assert.ok(notices.some(({ message }) => message === "Plan was not approved."));

	const cancelled = await chooseAndReviewSavedPlan({
		...ctx,
		ui: { ...ctx.ui, select: async () => undefined },
	}, async (task) => task(), { notApprovedNotice: "Plan was not approved." });
	assert.equal(cancelled, undefined);
	assert.equal(confirmations.length, 1, "cancelling selection cannot approve a plan");

	const headless = await chooseAndReviewSavedPlan({
		...ctx,
		hasUI: false,
	}, async (task) => task(), { notApprovedNotice: "Plan was not approved." });
	assert.equal(headless, undefined);
	assert.ok(notices.some(({ message }) => /No in-session approved plan found/.test(message)));
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log("Saved-plan review tests passed.");
