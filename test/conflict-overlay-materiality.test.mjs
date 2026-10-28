import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ConflictReviewComponent uses TypeScript parameter properties — run under the TS transform.
if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], {
			stdio: "inherit",
		});
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const ENTER = "\r";
const ESCAPE = "\u001b";

const { initTheme } = await import("@earendil-works/pi-coding-agent");
const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
const { showConflictReview } = await import("../src/ui/conflictOverlay.ts");

initTheme(undefined, false);
const previousColumns = process.stdout.columns;
process.stdout.columns = 120;

const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
const tui = { requestRender() {}, terminal: { columns: 120, rows: 40 } };

const storage = {
	id: "c-storage",
	label: "Storage",
	prompt: "Choose where sign-in information is stored.",
	options: [
		{ value: "cookies-0", label: "Keep the current sign-in experience (Recommended)", description: "Secure cookies.", recommended: true },
		{ value: "proposer-2-jwt-1", label: "Make sign-in data available to browser code", description: "JWTs in localStorage.", proposerLabel: "Proposer 2", recommended: false },
	],
};
const naming = {
	id: "c-naming",
	label: "Naming",
	prompt: "Choose the helper's name.",
	options: [
		{ value: "camel-0", label: "Use camelCase names (Recommended)", description: "Matches the module.", recommended: true },
		{ value: "proposer-3-snake-1", label: "Use snake_case names", description: "Matches the Python side.", proposerLabel: "Proposer 3", recommended: false },
	],
};

const render = (component) => component.render(100).map(stripTerminalSequences);
const ctxWith = (drive) => ({
	mode: "tui",
	ui: {
		custom: (factory) => new Promise((resolve) => {
			const component = factory(tui, theme, {}, resolve);
			drive(component);
		}),
	},
});

try {
	// A material conflict gets a tab; the detail is pre-answered and listed on Submit.
	{
		const result = await showConflictReview(ctxWith((component) => {
			const first = render(component).join("\n");
			assert.match(first, /0\/1 answered · 1 auto-reconciled/, "the header counts only material conflicts and names the auto-reconciled ones");
			assert.match(first, /□ Storage/);
			assert.doesNotMatch(first, /□ Naming/, "a detail conflict has no tab");
			assert.doesNotMatch(first, /Auto-reconciled/, "the conflict tab itself is unchanged");

			component.handleInput(ENTER); // take the recommended storage option → Submit tab
			const submit = render(component).join("\n");
			assert.match(submit, /Ready to submit/);
			assert.match(submit, /Storage: Keep the current sign-in experience \(Recommended\)/);
			assert.match(submit, /Auto-reconciled — rated details by the decision classifier, taking the recommendation:/);
			assert.match(submit, /Naming: Use camelCase names/);
			assert.doesNotMatch(submit, /Naming: Use camelCase names \(Recommended\)/, "the auto-reconciled line shows the outcome, not the tag");
			assert.match(submit, /Press Enter to submit/);
			component.handleInput(ENTER);
		}), [storage], { autoReconciled: [naming] });

		assert.equal(result.cancelled, false);
		assert.deepEqual(result.answers.get("c-storage"), { optionValue: "cookies-0", kind: "recommended", chatText: undefined });
		assert.deepEqual(result.answers.get("c-naming"), { optionValue: "camel-0", kind: "auto" });
	}

	// Esc still cancels the whole review.
	{
		const result = await showConflictReview(ctxWith((component) => {
			component.handleInput(ESCAPE);
		}), [storage], { autoReconciled: [naming] });
		assert.equal(result.cancelled, true);
	}

	// Nothing material: no overlay opens, and the auto answers are returned as-is.
	{
		const ctx = { mode: "tui", ui: { custom: () => { throw new Error("no overlay expected"); } } };
		const result = await showConflictReview(ctx, [], { autoReconciled: [naming] });
		assert.equal(result.cancelled, false);
		assert.deepEqual([...result.answers], [["c-naming", { optionValue: "camel-0", kind: "auto" }]]);
	}

	// Without the classifier the overlay reads exactly as before.
	{
		const result = await showConflictReview(ctxWith((component) => {
			const first = render(component).join("\n");
			assert.match(first, /0\/2 answered/);
			assert.doesNotMatch(first, /auto-reconciled/);
			component.handleInput(ENTER);
			component.handleInput(ENTER);
			const submit = render(component).join("\n");
			assert.doesNotMatch(submit, /Auto-reconciled/);
			component.handleInput(ENTER);
		}), [storage, naming]);
		assert.equal(result.cancelled, false);
		assert.equal(result.answers.size, 2);
		assert.equal(result.answers.get("c-naming").kind, "recommended");
	}
} finally {
	process.stdout.columns = previousColumns;
}

console.log("Conflict overlay materiality tests passed.");
