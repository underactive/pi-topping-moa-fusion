import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (error) {
		process.exit(error.status ?? 1);
	}
	process.exit(0);
}

const { initTheme } = await import("@earendil-works/pi-coding-agent");
const { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
const { showCancelOverlay } = await import("../src/ui/cancelOverlay.ts");
const { formatAgentMarkdown, showObserveOverlay } = await import("../src/ui/observeOverlay.ts");
const { showConflictReview } = await import("../src/ui/conflictOverlay.ts");
const { showPlanReview } = await import("../src/ui/planReviewOverlay.ts");
const { showVerificationFindings } = await import("../src/ui/verificationFindingsOverlay.ts");
const { showWorkingOverlay } = await import("../src/ui/workingOverlay.ts");

initTheme(undefined, false);
const previousColumns = process.stdout.columns;
const previousRows = process.stdout.rows;
process.stdout.columns = 120;
process.stdout.rows = 40;

const theme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
};
const tui = { requestRender() {}, terminal: { columns: 120, rows: 40 } };

function assertRoundedFrame(component, label) {
	const lines = component.render(80);
	assert.equal(lines[0], `╭${"─".repeat(74)}╮`, `${label} top border`);
	assert.equal(lines.at(-1), `╰${"─".repeat(74)}╯`, `${label} bottom border`);
	assert.ok(lines.some((line) => line === `├${"─".repeat(74)}┤`), `${label} separator`);
	assert.deepEqual([...new Set(lines.map(visibleWidth))], [76], `${label} rows keep one frame width`);
}

const unsafeMarkdown = formatAgentMarkdown({
	label: "Proposer 1",
	model: "test/model",
	task: "test task",
	messages: [{
		role: "assistant",
		content: [{ type: "text", text: "clipboard: \u001b]52;c;YWJj\u0007 cursor: \u001b[2D" }],
	}],
	state: "done",
});
assert.doesNotMatch(unsafeMarkdown, /[\u001b\u0007]/, "observed transcript text must not contain terminal controls");

try {
	let cancelComponent;
	await showCancelOverlay({
		mode: "tui",
		ui: { custom: async (factory) => { cancelComponent = factory(tui, theme, {}, () => {}); } },
	}, {
		title: "MoA fan-out",
		run: { agents: [{ label: "test/model", state: "running" }] },
		overlayOpen: true,
	});
	assertRoundedFrame(cancelComponent, "cancel");
	cancelComponent.dispose();

	let observeComponent;
	await showObserveOverlay({
		mode: "tui",
		ui: { custom: async (factory) => { observeComponent = factory(tui, theme, {}, () => {}); } },
	}, {
		title: "MoA fan-out",
		phase: "fanout",
		agents: [{ label: "Proposer 1", model: "test/model", task: "test task", messages: [], state: "working" }],
		overlayOpen: true,
	});
	assertRoundedFrame(observeComponent, "observe");
	observeComponent.dispose();

	let conflictComponent;
	await showConflictReview({
		mode: "tui",
		ui: { custom: async (factory) => { conflictComponent = factory(tui, theme, {}, () => {}); } },
	}, [{
		id: "conflict-1",
		label: "Storage",
		prompt: "Choose storage.",
		options: [{ value: "cookies", label: "Cookies (Recommended)", description: "Keep sessions secure.", recommended: true }],
	}]);
	assertRoundedFrame(conflictComponent, "conflict");
	conflictComponent.dispose();

	let longLabelConflictComponent;
	await showConflictReview({
		mode: "tui",
		ui: { custom: async (factory) => { longLabelConflictComponent = factory(tui, theme, {}, () => {}); } },
	}, [{
		id: "conflict-long-label",
		label: "Network refresh failure after timeout",
		prompt: "Choose what happens after timeout.",
		options: [{ value: "keep", label: "Keep saved data", description: "Keep the saved data.", recommended: true }],
	}]);
	const longLabelLines = longLabelConflictComponent.render(40).map(stripTerminalSequences);
	const tabStart = longLabelLines.findIndex((line) => line.includes("□ Network"));
	assert.notEqual(tabStart, -1, "selected conflict tab shows its expanded label");
	assert.ok(longLabelLines[tabStart].includes("Network refresh failure"), "selected conflict tab shows more than three label characters");
	assert.ok(longLabelLines[tabStart + 1].includes("after…"), "selected conflict tab wraps its 30-character label");
	assert.ok(longLabelLines[tabStart + 1].includes("✓ Submit"), "the tab bar keeps the other tabs inline after wrapping");
	longLabelConflictComponent.dispose();

	let planComponent;
	await showPlanReview({
		cwd: process.cwd(),
		ui: { custom: async (factory) => { planComponent = factory(tui, theme, {}, () => {}); } },
	}, "# Plan\n\n1. Keep behavior unchanged.");
	assertRoundedFrame(planComponent, "plan review");
	planComponent.dispose();

	let findingsComponent;
	await showVerificationFindings({
		mode: "tui",
		// The findings help row reads hints from the injected manager, so give it a real one.
		ui: { custom: async (factory) => { findingsComponent = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {}); } },
	}, "# Verification findings\n\n- Every step landed.");
	assertRoundedFrame(findingsComponent, "verification findings");
	findingsComponent.dispose();

	let workingComponent;
	await showWorkingOverlay(
		{
			mode: "tui",
			ui: { custom: async (factory) => { workingComponent = factory(tui, theme, {}, () => {}); } },
		},
		{ title: "Naming the plan", detail: "summarizing your prompt into a short plan name" },
		{},
	);
	assertRoundedFrame(workingComponent, "working");
	workingComponent.dispose();
} finally {
	process.stdout.columns = previousColumns;
	process.stdout.rows = previousRows;
}

console.log("Overlay chrome parity tests passed.");
