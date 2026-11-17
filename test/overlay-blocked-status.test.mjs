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
// record (so a wait both cover cannot flip between messages) and that every
// overlay that waits on a decision opts in while progress/read-only ones do not.

const { BLOCKED_ON_USER, deriveMoaProgramStatus } = await import("../src/ui/programStatus.ts");
const { PLAN_OVERLAY_OPTIONS, showOverlayPrompt } = await import("../src/ui/menu.ts");
const { showVerificationFindings } = await import("../src/ui/verificationFindingsOverlay.ts");
const { showPlanReview } = await import("../src/ui/planReviewOverlay.ts");
const { showPromptEditor } = await import("../src/ui/promptEditor.ts");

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

// 2. The shared prompt geometry carries it, and showOverlayPrompt forwards it.
assert.deepEqual({ ...PLAN_OVERLAY_OPTIONS.blocked }, EXPECTED, "shared overlay options opt in");
{
	let seen;
	await showOverlayPrompt({ ui: { custom: async (_factory, options) => { seen = options; } } }, () => ({ render: () => [], invalidate() {} }));
	assert.deepEqual({ ...seen.blocked }, EXPECTED, "showOverlayPrompt forwards the blocked option");
}

// 3. Overlays that wait on the user pass it through the real entry points.
function captureOptions(run) {
	const calls = [];
	const ctx = {
		mode: "tui",
		cwd: process.cwd(),
		ui: { custom: async (_factory, options) => { calls.push(options); return undefined; } },
	};
	return run(ctx).then(() => calls);
}
for (const [name, run] of [
	["verification findings", (ctx) => showVerificationFindings(ctx, "# findings")],
	["plan review", (ctx) => showPlanReview(ctx, "# plan", undefined, undefined, false)],
	["prompt editor (inline)", (ctx) => showPromptEditor(ctx, "Edit", "text")],
]) {
	const calls = await captureOptions(run);
	// The terminal-size probe may precede the overlay; the last call opens the overlay.
	assert.ok(calls.length >= 1, `${name} opens at least one custom component`);
	assert.deepEqual({ ...calls[calls.length - 1].blocked }, EXPECTED, `${name} reports the user as blocked`);
}

// 4. Coverage guard. Every src/ui file that opens a custom component must opt in
// via BLOCKED_ON_USER or the shared PLAN_OVERLAY_OPTIONS, unless it is a progress
// or read-only view that must NOT report the user as blocked. A new overlay that
// does neither fails here, forcing the decision to be made on purpose.
const NOT_BLOCKING = new Map([
	["workingOverlay.ts", "progress view; the work continues without the user"],
	["observeOverlay.ts", "read-only viewer opened by hotkey during a run"],
	["cancelOverlay.ts", "cancel affordance shown during a run, not a pending decision"],
	["dialog-fit.ts", "terminal-size probe; not an overlay"],
]);
const uiDir = fileURLToPath(new URL("../src/ui/", import.meta.url));
const callSite = /\bui\.custom\s*[<(]/;
// Comments and import lines do not count: importing the constant without passing it is no opt-in.
const isComment = /^\s*(\/\/|\/\*|\*|import\s)/;
for (const file of readdirSync(uiDir).filter((name) => name.endsWith(".ts")).sort()) {
	const code = readFileSync(`${uiDir}${file}`, "utf8").split("\n").filter((line) => !isComment.test(line)).join("\n");
	if (!callSite.test(code)) continue;
	const optsIn = /\bBLOCKED_ON_USER\b|\bPLAN_OVERLAY_OPTIONS\b/.test(code);
	if (NOT_BLOCKING.has(file)) {
		assert.ok(!/\bBLOCKED_ON_USER\b/.test(code), `${file} (${NOT_BLOCKING.get(file)}) must not report the user as blocked`);
	} else {
		assert.ok(optsIn, `${file} opens a custom component but does not pass \`blocked\`; add BLOCKED_ON_USER, or list it in NOT_BLOCKING with a reason`);
	}
}

console.log("Overlay blocked-status tests passed.");
