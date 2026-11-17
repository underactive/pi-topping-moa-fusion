import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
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

import { mountOpenTui } from "@underactive/pi-topping-opentui/host";
import { MOCKUP_PALETTE } from "@underactive/pi-topping-opentui/theme";
import { createElement } from "react";
import {
	dialogFits,
	DIALOG_MAX_HEIGHT,
	MIN_SIZE_PROBE_HOST_VERSION,
	MOA_CANCEL_DIALOG_SIZE,
	MOA_CONFLICT_DIALOG_SIZE,
	MOA_EXTENSION_SELECT_DIALOG_SIZE,
	MOA_FINDINGS_DIALOG_SIZE,
	MOA_MODEL_PICKER_DIALOG_SIZE,
	MOA_OBSERVE_DIALOG_SIZE,
	MOA_PLAN_REVIEW_DIALOG_SIZE,
	MOA_PREFLIGHT_DIALOG_SIZE,
	MOA_PROMPT_DIALOG_SIZE,
	MOA_ROSTER_DIALOG_SIZE,
	MOA_SETTINGS_DIALOG_SIZE,
	MOA_SLOTS_DEBATE_DIALOG_SIZE,
	MOA_SLOTS_OPINION_DIALOG_SIZE,
	MOA_TABLE_DIALOG_SIZE,
	MOA_WORKING_DIALOG_SIZE,
	readTerminalSize,
} from "../src/ui/dialog-fit.ts";
import { MoaSettings } from "../src/ui/generated/moa/settings.ts";
import { RosterManager } from "../src/ui/generated/moa/roster.ts";
import { MoaPreflight } from "../src/ui/generated/moa/preflight.ts";
import { ModelSlots } from "../src/ui/generated/moa/pickers.ts";
import { ModelThinkingPicker } from "../src/ui/generated/moa/model-picker.ts";
import { CancelOverlay, WorkingOverlay, ExtensionSelect } from "../src/ui/generated/moa/overlays.ts";
import { ObserveOverlay, PlanReview, FindingsViewer } from "../src/ui/generated/moa/review.ts";
import { ConflictReview } from "../src/ui/generated/moa/conflict.ts";
import { MoaTable } from "../src/ui/generated/moa/progress.ts";
import { PromptEditor } from "../src/ui/generated/moa/prompt-editor.ts";
import { MODELS, DEFAULT_SETTINGS, ROSTERS, CONFLICTS, AUTO_RECONCILED, VERIFIER_FINDINGS, SYNTHESIZED_PLAN } from "../src/ui/generated/moa/data.ts";
import { MOA_TABLE_FIXTURE } from "../src/ui/generated/moa/run.ts";

const noop = () => {};
const W = 96;

function measure(element, frame = { columns: 160, rows: 80 }) {
	const mounted = mountOpenTui(element, { width: frame.columns, height: frame.rows, theme: MOCKUP_PALETTE, fitContent: true });
	try {
		const rows = mounted.charFrame().split("\n");
		return { columns: Math.max(...rows.map((row) => [...row.trimEnd()].length)), rows: rows.length };
	} finally {
		mounted.unmount();
	}
}

const dialogs = [
	["settings", MOA_SETTINGS_DIALOG_SIZE, createElement(MoaSettings, { width: W, models: MODELS, settings: DEFAULT_SETTINGS, onSave: noop, onCancel: noop, onRosters: noop })],
	["roster", MOA_ROSTER_DIALOG_SIZE, createElement(RosterManager, { width: W, models: MODELS, rosters: ROSTERS, onChange: noop, onDone: noop })],
	["preflight", MOA_PREFLIGHT_DIALOG_SIZE, createElement(MoaPreflight, { width: W, models: MODELS, rosters: ROSTERS, suggestionNote: "suggestion", suggestedRoster: "balanced", onDone: noop })],
	["slots-opinion", MOA_SLOTS_OPINION_DIALOG_SIZE, createElement(ModelSlots, { width: W, models: MODELS, title: "MF Opinion — choose opinion models", kind: "Opinion", min: 1, max: 5, onDone: noop })],
	["slots-debate", MOA_SLOTS_DEBATE_DIALOG_SIZE, createElement(ModelSlots, { width: W, models: MODELS, title: "MF Debate — choose debating models", kind: "Debater", min: 2, max: 5, rounds: { value: 3, min: 2, max: 6 }, onDone: noop })],
	["model-picker", MOA_MODEL_PICKER_DIALOG_SIZE, createElement(ModelThinkingPicker, { width: W, title: "Explore agent", models: MODELS, onDone: noop })],
	["cancel", MOA_CANCEL_DIALOG_SIZE, createElement(CancelOverlay, { width: 84, title: "MoA run", agents: [{ label: "a", state: "running", loopCount: 0, ctx: 1, ctxWindow: 2 }], onCancel: noop, onCancelAll: noop, onClose: noop })],
	["working", MOA_WORKING_DIALOG_SIZE, createElement(WorkingOverlay, { width: 72, title: "Naming the plan", detail: "detail", note: "note", skipLabel: "Skip naming", elapsedMs: 1000, spin: 0 })],
	["observe", MOA_OBSERVE_DIALOG_SIZE, createElement(ObserveOverlay, { width: W, height: 36, title: "MoA run", phase: "fan-out", spin: 0, agents: [{ label: "a", model: "m", task: "t", state: "working", lines: ["line"] }], onClose: noop })],
	["extension-select", MOA_EXTENSION_SELECT_DIALOG_SIZE, createElement(ExtensionSelect, { width: 84, title: "Verification\nquestion", options: ["one", "two"], onDone: noop })],
	["conflict", MOA_CONFLICT_DIALOG_SIZE, createElement(ConflictReview, { width: W, conflicts: CONFLICTS, autoReconciled: AUTO_RECONCILED, onDone: noop })],
	["plan-review", MOA_PLAN_REVIEW_DIALOG_SIZE, createElement(PlanReview, { width: W, height: 36, planName: "plan", synthesizer: { provider: "anthropic", id: "claude-opus-4-5" }, proposers: [{ provider: "anthropic", id: "claude-opus-4-5" }], allowChat: true, onDone: noop })],
	["findings", MOA_FINDINGS_DIALOG_SIZE, createElement(FindingsViewer, { width: W, height: 36, markdown: VERIFIER_FINDINGS, onClose: noop })],
	["table", MOA_TABLE_DIALOG_SIZE, createElement(MoaTable, { run: MOA_TABLE_FIXTURE, width: W, planName: "plan", height: 36, frozen: true })],
	["prompt", MOA_PROMPT_DIALOG_SIZE, createElement(PromptEditor, { width: W, height: 36, title: "Edit plan", prefill: SYNTHESIZED_PLAN, blink: false, onSubmit: noop, onCancel: noop })],
];

test("the size thresholds include the generated dialogs' content", () => {
	for (const [name, size, element] of dialogs) {
		const measured = measure(element);
		assert.ok(measured.columns + 2 >= size.columns, `${name}: measured columns ${measured.columns} fit the threshold ${size.columns}`);
		assert.ok(measured.rows <= size.rows, `${name}: measured rows ${measured.rows} fit the threshold ${size.rows}`);
		assert.ok(size.columns > 40 && size.rows > 8, `${name}: threshold is sane`);
	}
});

test("dialogFits needs every column and every row of the dialog", () => {
	for (const dialog of [MOA_SETTINGS_DIALOG_SIZE, MOA_PROMPT_DIALOG_SIZE]) {
		assert.equal(dialogFits(dialog, dialog), true, "a terminal exactly the dialog's size fits it");
		assert.equal(dialogFits({ columns: dialog.columns + 60, rows: dialog.rows + 30 }, dialog), true);
		assert.equal(dialogFits({ columns: dialog.columns - 1, rows: dialog.rows + 30 }, dialog), false, "one column short");
		assert.equal(dialogFits({ columns: dialog.columns + 60, rows: dialog.rows - 1 }, dialog), false, "one row short");
	}
	assert.equal(dialogFits(undefined, MOA_SETTINGS_DIALOG_SIZE), false, "unknown size is too small");
});

test("dialogs may take every row (maxHeight 1) so rows compare directly", () => {
	assert.equal(DIALOG_MAX_HEIGHT, 1);
});

test("readTerminalSize asks through ctx.ui.custom once, with the options signature", async () => {
	let calls = 0;
	const ctx = {
		ui: {
			custom: async (factory, options) => {
				calls += 1;
				assert.equal(options.overlay, true);
				let out;
				factory(
					{ terminal: { columns: 120, rows: 40 } },
					{},
					{},
					(value) => {
						out = value;
					},
				);
				return out;
			},
		},
	};
	const size = await readTerminalSize(ctx);
	assert.deepEqual(size, { columns: 120, rows: 40 });
	assert.equal(calls, 1);
});

test("readTerminalSize resolves undefined for an unknown or partial size", async () => {
	const ctx = {
		ui: {
			custom: async (factory, _options) => {
				let out;
				factory({ terminal: {} }, {}, {}, (value) => {
					out = value;
				});
				return out;
			},
		},
	};
	assert.equal(await readTerminalSize(ctx), undefined);
});

test("the probe is skipped before pi 1.3.0", async () => {
	let called = false;
	const ctx = {
		ui: {
			custom: async () => {
				called = true;
			},
		},
	};
	assert.equal(await readTerminalSize(ctx, "1.2.0"), undefined);
	assert.equal(called, false);
	assert.ok(MIN_SIZE_PROBE_HOST_VERSION === "1.3.0");
});
