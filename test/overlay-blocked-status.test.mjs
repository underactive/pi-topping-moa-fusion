import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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

// pi 1.5.1+ reports "blocked on the user" for overlays that pass the `blocked`
// option of `ctx.ui.custom()`. MoA's ProgramStatusBridge reports the same state
// for the waits it counts. These tests pin that the two write one identical
// record (so a wait both cover cannot flip between messages), that every dialog
// that waits on a decision opts in, and that the progress views do not.

const { BLOCKED_ON_USER, deriveMoaProgramStatus } = await import("../src/ui/programStatus.ts");
const { showVerificationFindings } = await import("../src/ui/verificationFindingsOverlay.ts");
const { showPlanReview } = await import("../src/ui/planReviewOverlay.ts");
const { showPromptEditor } = await import("../src/ui/promptEditor.ts");
const { showConflictReview } = await import("../src/ui/conflictOverlay.ts");
const { showCancelOverlay } = await import("../src/ui/cancelOverlay.ts");
const { showObserveOverlay } = await import("../src/ui/observeOverlay.ts");
const { confirmPrompt, selectPrompt } = await import("../src/ui/selectPrompt.ts");
const { showWorkingOverlay } = await import("../src/ui/workingOverlay.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

// The literal is deliberate: it pins what a terminal user sees, independent of
// the shared constant, and matches the records asserted in program-status.test.mjs.
const EXPECTED = { kind: "question", message: "MoA Fusion is waiting for you" };

// 1. One record, two writers.
assert.deepEqual({ ...BLOCKED_ON_USER }, EXPECTED, "the overlay option is the documented waiting record");
const base = { piRunActive: false, inFlight: false, engaged: false };
for (const [label, activity] of [
	["questionnaire / plan review wait", { ...base, awaitingUser: true }],
	["paused progress widget", { ...base, engaged: true, widget: { waiting: true, phase: "Verify" } }],
]) {
	const derived = deriveMoaProgramStatus(activity);
	assert.equal(derived.owner, "moa", label);
	assert.deepEqual(
		derived.status,
		{ state: "blocked", ...EXPECTED },
		`${label}: the bridge reports the same record pi reports for a blocked overlay`,
	);
}

// 2. Dialogs that wait on the user pass the record through the real entry points,
// and may take every row of the terminal (the dialog fits itself inside).
const conflict = {
	id: "c1",
	label: "Storage",
	prompt: "Choose.",
	options: [{ value: "a", label: "A (Recommended)", description: "", recommended: true }],
};
for (const [name, run] of [
	["verification findings", (ctx) => showVerificationFindings(ctx, "# findings")],
	["plan review", (ctx) => showPlanReview(ctx, "# plan", undefined, undefined, false)],
	["prompt editor", (ctx) => showPromptEditor(ctx, "Edit", "text")],
	["conflict review", (ctx) => showConflictReview(ctx, [conflict])],
	["select prompt", (ctx) => selectPrompt(ctx, "Pick one", ["A", "B"], { escNote: "Esc picks nothing.", cancelHint: "Pick nothing." })],
	["confirm prompt", (ctx) => confirmPrompt(ctx, "Sure?", "Really.", { confirm: "Yes", decline: "No", escNote: "Esc declines.", cancelHint: "Decline." })],
]) {
	const h = dialogHarness();
	const pending = run(h.ctx);
	await h.mounted();
	assert.equal(h.mounts.length, 1, `${name} opens exactly one custom component`);
	assert.deepEqual({ ...h.options().blocked }, EXPECTED, `${name} reports the user as blocked`);
	assert.equal(h.options().overlayOptions.maxHeight, "100%", `${name} may take every row`);
	h.send(KEYS.escape);
	await pending;
}

// 3. The progress views must NOT report the user as blocked: the run continues while
// they are open, and closing them is not a decision.
{
	const run = { agents: [{ label: "test/model", state: "running" }], cancel() {}, cancelAll() {} };
	const h = dialogHarness();
	const pending = showCancelOverlay(h.ctx, { title: "MoA fan-out", run, overlayOpen: true });
	await h.mounted();
	assert.equal(h.options().blocked, undefined, "the cancel list is an affordance, not a pending decision");
	assert.equal(h.options().overlay, true);
	h.send(KEYS.escape);
	await pending;
}
{
	const h = dialogHarness();
	const pending = showObserveOverlay(h.ctx, {
		title: "MoA fan-out",
		phase: "fanout",
		agents: [{ label: "Proposer 1", model: "test/model", task: "t", messages: [], state: "working" }],
		overlayOpen: true,
	});
	await h.mounted();
	assert.equal(h.options().blocked, undefined, "the observer is a read-only viewer opened by hotkey during a run");
	h.send(KEYS.escape);
	await pending;
}
{
	const h = dialogHarness();
	const pending = showWorkingOverlay(h.ctx, { title: "Naming the plan", detail: "summarizing", note: "n", skipLabel: "Skip naming", onSkip() {} }, {});
	await h.mounted();
	assert.equal(h.options().blocked, undefined, "the working card is a progress view; the work continues without the user");
	h.send(KEYS.escape);
	await pending;
}

// 4. Coverage guard. Every dialog is mounted by src/ui/moa-dialogs.ts, which decides per
// dialog whether pi is told the user is blocked. No other hand-written src/ui file may open
// a custom component, so a new overlay cannot bypass that decision by accident.
const uiDir = fileURLToPath(new URL("../src/ui/", import.meta.url));
const callSite = /\bui\.custom\s*[<(]/;
// Comments and import lines do not count.
const isComment = /^\s*(\/\/|\/\*|\*|import\s)/;
const ALLOWED = new Map([
	["moa-dialogs.ts", "mounts every generated dialog; decision dialogs through showOpenTuiDialog (blocked), the cancel list, observer and working card through showOpenTuiOverlay (not blocked)"],
]);
for (const file of readdirSync(uiDir).filter((name) => name.endsWith(".ts")).sort()) {
	const code = readFileSync(`${uiDir}${file}`, "utf8").split("\n").filter((line) => !isComment.test(line)).join("\n");
	if (!callSite.test(code)) continue;
	assert.ok(ALLOWED.has(file), `${file} opens a custom component outside the adapters; route it through moa-dialogs.ts so the blocked decision is made on purpose`);
}
{
	const adapters = readFileSync(`${uiDir}moa-dialogs.ts`, "utf8");
	assert.match(adapters, /function LiveCancelOverlay[\s\S]*?showOpenTuiOverlay</, "the cancel list is opened through the non-blocking mount");
	assert.match(adapters, /function LiveObserveOverlay[\s\S]*?showOpenTuiOverlay</, "the observer is opened through the non-blocking mount");
	assert.match(adapters, /function openWorkingOverlayDialog[\s\S]*?showOpenTuiOverlay</, "the working card is opened through the non-blocking mount");
	assert.match(adapters, /title: WAITING/, "decision dialogs report the shared waiting record");
}

console.log("Overlay blocked-status tests passed.");
