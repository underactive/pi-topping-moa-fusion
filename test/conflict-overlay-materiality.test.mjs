import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The generated dialogs import pi's extension API, so run under the TS transform.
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

const { showConflictReview } = await import("../src/ui/conflictOverlay.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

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

// A material conflict gets a tab; the detail is pre-answered and listed on Submit.
{
	const h = dialogHarness();
	const pending = showConflictReview(h.ctx, [storage], { autoReconciled: [naming] });
	await h.mounted();
	assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" }, "the review reports the user as blocked");
	const first = h.text();
	assert.match(first, /0\/1 answered · 1 auto-reconciled/, "the status counts only material conflicts and names the auto-reconciled ones");
	assert.match(first, /□ Storage/);
	assert.doesNotMatch(first, /□ Naming/, "a detail conflict has no tab");
	assert.doesNotMatch(first, /AUTO-RECONCILED/, "the conflict tab itself is unchanged");

	h.send(KEYS.enter); // take the recommended storage option → Submit tab
	const submit = h.text();
	assert.match(submit, /READY TO SUBMIT/);
	assert.match(submit, /Storage: Keep the current sign-in experience \(Recommended\)/);
	assert.match(submit, /AUTO-RECONCILED BY THE DECISION CLASSIFIER/);
	assert.match(submit, /Naming: Use camelCase names/);
	assert.doesNotMatch(submit, /Naming: Use camelCase names \(Recommended\)/, "the auto-reconciled line shows the outcome, not the tag");
	assert.match(submit, /Send every answer to the synthesizer/);
	h.send(KEYS.enter);

	const result = await pending;
	assert.equal(result.cancelled, false);
	assert.deepEqual(result.answers.get("c-storage"), { optionValue: "cookies-0", kind: "recommended" });
	assert.deepEqual(result.answers.get("c-naming"), { optionValue: "camel-0", kind: "auto" });
}

// Esc still cancels the whole review.
{
	const h = dialogHarness();
	const pending = showConflictReview(h.ctx, [storage], { autoReconciled: [naming] });
	await h.mounted();
	h.send(KEYS.escape);
	const result = await pending;
	assert.equal(result.cancelled, true);
}

// Nothing material: no overlay opens, and the auto answers are returned as-is.
{
	const ctx = { mode: "tui", ui: { custom: () => { throw new Error("no overlay expected"); } } };
	const result = await showConflictReview(ctx, [], { autoReconciled: [naming] });
	assert.equal(result.cancelled, false);
	assert.deepEqual([...result.answers], [["c-naming", { optionValue: "camel-0", kind: "auto" }]]);
}

// Outside TUI mode there is no overlay surface either.
{
	const ctx = { mode: "rpc", ui: { custom: () => { throw new Error("no overlay expected"); } } };
	const result = await showConflictReview(ctx, [storage], { autoReconciled: [naming] });
	assert.equal(result.cancelled, false);
	assert.deepEqual([...result.answers], [["c-naming", { optionValue: "camel-0", kind: "auto" }]]);
}

// Without the classifier the review reads exactly as before.
{
	const h = dialogHarness();
	const pending = showConflictReview(h.ctx, [storage, naming]);
	await h.mounted();
	const first = h.text();
	assert.match(first, /0\/2 answered/);
	assert.doesNotMatch(first, /auto-reconciled/);
	h.send(KEYS.enter, KEYS.enter);
	const submit = h.text();
	assert.match(submit, /READY TO SUBMIT/);
	assert.doesNotMatch(submit, /AUTO-RECONCILED/);
	h.send(KEYS.enter);
	const result = await pending;
	assert.equal(result.cancelled, false);
	assert.equal(result.answers.size, 2);
	assert.equal(result.answers.get("c-naming").kind, "recommended");
}

// The chat option takes free text and records it as a chat answer.
{
	const h = dialogHarness();
	const pending = showConflictReview(h.ctx, [storage]);
	await h.mounted();
	h.send(KEYS.down, KEYS.down, KEYS.enter); // Chat about this
	assert.match(h.text(), /your message to the synthesizer/);
	h.send("use both", KEYS.enter, KEYS.enter);
	const result = await pending;
	assert.deepEqual(result.answers.get("c-storage"), { optionValue: "__chat__", kind: "chat", chatText: "use both" });
}

// At 80x24 the review keeps its buttons on screen and windows the options.
{
	const h = dialogHarness({ rows: 24, columns: 80 });
	const pending = showConflictReview(h.ctx, [storage, naming], { autoReconciled: [naming] });
	await h.mounted();
	const lines = h.lines(80);
	assert.ok(lines.length <= 24, `the review fits 24 rows, drew ${lines.length}`);
	assert.match(lines.join("\n"), /Submit\s+Cancel run/);
	h.send(KEYS.escape);
	await pending;
}

console.log("Conflict review tests passed.");
