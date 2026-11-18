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

const tempRoot = mkdtempSync(path.join(tmpdir(), "opinion-picker-test-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
try {
	process.env.PI_CODING_AGENT_DIR = path.join(tempRoot, "agent");
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

	const { showOpinionModelPicker } = await import("../src/ui/opinionModelPicker.ts");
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

	// Sparse slots assigned out of order come back slot-ordered, each with its own level.
	{
		const h = harness();
		const pending = showOpinionModelPicker(h.ctx, "medium");
		await h.mounted();
		const initial = h.text();
		assert.match(initial, /MF OPINION — CHOOSE OPINION MODELS/);
		assert.doesNotMatch(initial, /Mixture of Agents|Synthesizer|Implementer|Verifier|Rounds/);
		for (let index = 1; index <= 5; index++) assert.match(h.row(`Opinion ${index}`), /\(none\)/);
		assert.match(h.row("Opinion 1"), /▸/);
		assert.match(initial, /needs 1 opinion model/);

		h.send(KEYS.down, KEYS.down);
		assign(h, "haiku", KEYS.down); // Opinion 3, high
		assert.doesNotMatch(h.text(), /needs/, "one assignment enables the action");
		h.send(KEYS.up, KEYS.up);
		assign(h, "opus", KEYS.up); // Opinion 1, low
		assert.match(h.row("Opinion 1"), /anthropic\/claude-opus-4-6 · thinking low/);
		assert.match(h.row("Opinion 3"), /anthropic\/claude-haiku-4-5 · thinking high/);
		assert.match(h.row("Opinion 2"), /\(none\)/);
		h.send(KEYS.tab, KEYS.enter); // Get opinions

		const result = await pending;
		assert.deepEqual(result.models, [
			{ provider: "anthropic", id: "claude-opus-4-6" },
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		]);
		assert.deepEqual(result.thinking, ["low", "high"]);
		assert.equal(result.thinkingSelections["anthropic/claude-opus-4-6"], "low");
		assert.equal(result.thinkingSelections["anthropic/claude-haiku-4-5"], "high");
	}

	// Esc from the overview cancels the picker.
	{
		const h = harness();
		const pending = showOpinionModelPicker(h.ctx, "medium");
		await h.mounted();
		h.send(KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// At 80x24 every slot row and the buttons stay on screen.
	{
		const h = harness({ rows: 24, columns: 80 });
		const pending = showOpinionModelPicker(h.ctx, "medium");
		await h.mounted();
		const lines = h.lines(80);
		assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
		for (let index = 1; index <= 5; index++) assert.match(h.row(`Opinion ${index}`, 80), /\(none\)/);
		assert.match(lines.join("\n"), /Get opinions\s+Cancel/);
		h.send(KEYS.escape);
		await pending;
	}

	console.log("Opinion model picker tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
