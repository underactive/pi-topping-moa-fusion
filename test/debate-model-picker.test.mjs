import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (error) {
		process.exit(error.status ?? 1);
	}
	process.exit(0);
}

const tempRoot = mkdtempSync(path.join(tmpdir(), "debate-picker-test-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
try {
	process.env.PI_CODING_AGENT_DIR = path.join(tempRoot, "agent");
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

	const { showDebateModelPicker, slotHighlights } = await import("../src/ui/debateModelPicker.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

	const models = [
		{ provider: "anthropic", id: "claude-haiku-4-5", reasoning: true },
		{ provider: "anthropic", id: "claude-opus-4-6", reasoning: true },
	];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		find: () => undefined,
		getRegisteredProviderIds: () => [],
	};
	const harness = (size) => dialogHarness({ ...size, model: models[1], modelRegistry: registry });
	const assign = (h, filter, thinkingDirection) => {
		h.send(KEYS.enter);
		h.send(filter);
		if (thinkingDirection) h.send(KEYS.tab, thinkingDirection);
		h.send(KEYS.enter);
	};

	// Highlights: the saved debaters by slot, the active model elsewhere; never an assignment.
	assert.deepEqual(
		slotHighlights([models[0]], models[1], 3),
		[{ ref: models[0] }, { ref: models[1] }, { ref: models[1] }],
	);
	assert.deepEqual(slotHighlights([], undefined, 2), [undefined, undefined]);

	// The overview opens with every slot empty, Start debate blocked, and Rounds at the saved value.
	{
		const h = harness();
		const pending = showDebateModelPicker(h.ctx, "medium");
		await h.mounted();
		assert.deepEqual({ ...h.options().overlayOptions }, { width: 96, maxHeight: "100%" }, "the overlay may take every row; the dialog fits itself");
		const initial = h.text();
		assert.match(initial, /MF DEBATE — CHOOSE DEBATING MODELS/);
		assert.doesNotMatch(initial, /Mixture of Agents|Synthesizer|Implementer|Verifier|Opinion/);
		for (let index = 1; index <= 5; index++) assert.match(h.row(`Debater ${index}`), /\(none\)/);
		assert.match(h.row("Debater 1"), /▸/);
		assert.match(h.row("Rounds"), /‹ 3 ›/);
		assert.match(initial, /needs 2 more debating models/);

		// Rounds row: ←/→ adjust and clamp to 2–5.
		h.send(KEYS.down, KEYS.down, KEYS.down, KEYS.down, KEYS.down);
		assert.match(h.row("Rounds"), /▸/);
		for (let i = 0; i < 4; i++) h.send(KEYS.right);
		assert.match(h.row("Rounds"), /‹ 5 ›/, "rounds clamp at the maximum");
		h.send(KEYS.left);
		assert.match(h.row("Rounds"), /‹ 4 ›/);
		for (let i = 0; i < 10; i++) h.send(KEYS.left);
		assert.match(h.row("Rounds"), /‹ 2 ›/, "rounds clamp at the minimum");
		h.send(KEYS.right, KEYS.right);
		assert.match(h.row("Rounds"), /‹ 4 ›/);

		// Enter on the Rounds row is a no-op: still the overview.
		h.send(KEYS.enter);
		assert.match(h.text(), /MF DEBATE — CHOOSE DEBATING MODELS/, "still on the overview");

		// One assignment is not enough for a debate; two enable the action.
		for (let i = 0; i < 5; i++) h.send(KEYS.up);
		assign(h, "haiku", KEYS.down); // Debater 1, medium → high
		assert.match(h.text(), /needs 1 more debating model/);
		h.send(KEYS.down, KEYS.down);
		assign(h, "opus", KEYS.up); // Debater 3, medium → low
		assert.doesNotMatch(h.text(), /needs/, "two assignments enable the action");
		assert.match(h.row("Debater 1"), /anthropic\/claude-haiku-4-5 · thinking high/);
		assert.match(h.row("Debater 3"), /anthropic\/claude-opus-4-6 · thinking low/);
		assert.match(h.row("Debater 2"), /\(none\)/, "the skipped slot stays unassigned");

		h.send(KEYS.tab, KEYS.enter); // Start debate
		const result = await pending;
		assert.deepEqual(result.models, [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "anthropic", id: "claude-opus-4-6" },
		]);
		assert.deepEqual(result.thinking, ["high", "low"]);
		assert.equal(result.rounds, 4, "the adjusted rounds value rides on the result");
		assert.equal(result.thinkingSelections["anthropic/claude-haiku-4-5"], "high");
		assert.equal(result.thinkingSelections["anthropic/claude-opus-4-6"], "low");
	}

	// Esc from the overview cancels the picker.
	{
		const h = harness();
		const pending = showDebateModelPicker(h.ctx, "medium");
		await h.mounted();
		h.send(KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// At 80x24 the overview keeps every row and its buttons; the legend leaves out ⌫.
	{
		const h = harness({ rows: 24, columns: 80 });
		const pending = showDebateModelPicker(h.ctx, "medium");
		await h.mounted();
		const lines = h.lines(80);
		assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
		for (let index = 1; index <= 5; index++) assert.match(h.row(`Debater ${index}`, 80), /\(none\)/);
		assert.match(lines.join("\n"), /Start debate\s+Cancel/);
		// The legend row, not the hint above it, which still says "⌫ clears it".
		assert.doesNotMatch(h.row("esc cancel", 80), /⌫/, "a legend too wide for 80 columns leaves out ⌫");
		h.send(KEYS.escape);
		await pending;
	}

	// No UI, or no TUI: nothing to pick with.
	assert.equal(await showDebateModelPicker({ hasUI: false, mode: "tui" }, "medium"), undefined);
	assert.equal(await showDebateModelPicker({ hasUI: true, mode: "rpc", ui: {}, modelRegistry: registry }, "medium"), undefined);

	console.log("Debate model picker tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
