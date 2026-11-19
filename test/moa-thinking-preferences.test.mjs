import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

const {
	THINKING_LEVELS,
	isThinkingLevel,
} = await import("../src/shared/modelRefs.ts");
const {
	defaultThinkingForModel,
	thinkingOptionsForModel,
} = await import("../src/config/settings.ts");

const baseConfig = { mode: "single", proposers: [], thinkingOverrides: {} };

// `max` is a distinct level, ordered after `xhigh`, not an alias for it.
assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
assert.equal(isThinkingLevel("max"), true);
assert.equal(isThinkingLevel("turbo"), false);

// ── Registry levels are the whole answer ─────────────────────────────
// Returned in pi's canonical order regardless of the order given, and never
// widened: a level the registry omits is one the backend would refuse.
assert.deepEqual(thinkingOptionsForModel(["off", "xhigh"]), ["off", "xhigh"]);
assert.deepEqual(thinkingOptionsForModel(["max", "off", "high"]), ["off", "high", "max"]);
assert.deepEqual(thinkingOptionsForModel([]), []);

// ── Default selection ────────────────────────────────────────────────
const levels = ["off", "low", "medium", "high"];

// A saved choice wins when the registry still supports it.
assert.equal(
	defaultThinkingForModel("test/saved", { ...baseConfig, thinkingOverrides: { "test/saved": "high" } }, "low", levels),
	"high",
);
// …and is ignored when it does not, rather than selecting an unusable level.
const stale = { ...baseConfig, thinkingOverrides: { "test/saved": "max" } };
assert.equal(defaultThinkingForModel("test/saved", stale, "low", levels), "low");
// With no usable saved or current level, fall back to medium, then to whatever exists.
assert.equal(defaultThinkingForModel("test/saved", stale, "xhigh", levels), "medium");
assert.equal(defaultThinkingForModel("test/unseen", baseConfig, "xhigh", ["off", "max"]), "off");

// Runtime selections remain slot-specific even when two proposer slots use the same model.
const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-thinking-picker-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
try {
	process.env.PI_CODING_AGENT_DIR = tempRoot;
	const { moaDefaultLevelFor, showImplementingModelPicker, showModelThinkingPicker, showMoaModelPicker } = await import("../src/ui/moaModelPicker.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

	// The picker's host default is the same policy as the saved/current chain.
	const levelFor = moaDefaultLevelFor({ ...baseConfig, thinkingOverrides: { "test/saved": "high" } }, "low");
	assert.equal(levelFor({ provider: "test", id: "saved" }, levels), "high", "a saved override wins");
	assert.equal(levelFor({ provider: "test", id: "other" }, levels), "low", "else the session's current level");
	assert.equal(levelFor({ provider: "test", id: "other" }, ["off", "max"]), "off", "else whatever the registry offers");

	const model = { provider: "test", id: "same-model", reasoning: true };
	const harness = (list = [model]) => dialogHarness({ model: list[0], modelRegistry: { getAvailable: () => list } });

	{
		const h = harness();
		const pending = showMoaModelPicker(h.ctx, "medium");
		await h.mounted();
		assert.match(h.text(), /Mixture of Agents Fusion/);
		assert.match(h.text(), /Single model/);
		h.send(KEYS.enter); // choose MoA → overview

		// Proposer 1 → thinking high. `/` opens the Model pane's filter.
		h.send(KEYS.down, KEYS.enter);
		h.send("/", "t");
		assert.match(h.text(), /\/ t/, "the filter shows what was typed");
		assert.match(h.text(), /Select/);
		assert.match(h.text(), /Cancel/);
		h.send(KEYS.backspace, KEYS.enter); // clears the filter, then closes it
		h.send(KEYS.tab, KEYS.down, KEYS.enter); // thinking pane: medium → high, confirm

		// Proposer 2 (same model) → thinking low.
		h.send(KEYS.down, KEYS.enter, KEYS.tab, KEYS.up, KEYS.enter);

		// Slot-specific thinking survives even though both slots share a model.
		assert.match(h.row("Proposer 1"), /thinking high/);
		assert.match(h.row("Proposer 2"), /thinking low/);

		// Re-opening a committed slot restores its own thinking; cancelling keeps it.
		h.send(KEYS.up, KEYS.enter);
		assert.match(h.text(), /◉ \d High/, "the slot picker re-opens on the slot's own level");
		h.send(KEYS.escape);
		assert.match(h.row("Proposer 1"), /thinking high/, "cancelling preserves the slot's thinking");

		// Synthesizer → thinking high; implementer/verifier keep their defaults.
		for (let i = 0; i < 5; i++) h.send(KEYS.down); // Synthesizer
		h.send(KEYS.enter, KEYS.tab, KEYS.down, KEYS.enter);
		h.send(KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter); // Implementer: open, Thinking pane, confirm
		h.send(KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter); // Verifier
		assert.match(h.row("Synthesizer"), /thinking high/);
		assert.match(h.row("Implementer"), /thinking medium/);

		h.send(KEYS.tab, KEYS.enter); // Start fan-out
		const result = await pending;
		assert.equal(result.mode, "moa");
		assert.deepEqual(result.proposerThinking, ["high", "low"]);
		assert.equal(result.proposers[0].id, "same-model");
		assert.equal(result.proposers[1].id, "same-model");
		assert.equal(result.synthesizerThinking, "high");
	}

	// The implementing-model picker is the same two-pane picker on its own.
	{
		const h = harness();
		const pending = showImplementingModelPicker(h.ctx, "medium");
		await h.mounted();
		assert.match(h.text(), /IMPLEMENTING MODEL — CHOOSE A MODEL AND THINKING LEVEL/);
		h.send("/", "t");
		assert.match(h.text(), /\/ t/);
		assert.match(h.text(), /Select/);
		assert.match(h.text(), /Cancel/);
		h.send(KEYS.escape); // clears and closes the filter
		assert.match(h.text(), /IMPLEMENTING MODEL/, "the first esc only leaves the filter");
		h.send(KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// A hand-picked level survives filter edits while the same model stays
	// selected; moving to another model applies that model's saved/current default.
	{
		const alpha = { provider: "test", id: "alpha", reasoning: true };
		const beta = { provider: "test", id: "beta", reasoning: true };
		const h = harness([alpha, beta]);
		const pending = showModelThinkingPicker(h.ctx, "medium", "Pick one");
		await h.mounted();
		assert.match(h.text(), /◉ \d Medium/, "the session's level is the default");
		h.send(KEYS.tab, KEYS.down); // → thinking pane, medium → high
		assert.match(h.text(), /◉ \d High/);
		h.send(KEYS.left, "/", "a"); // back to the models, filter: both match; alpha stays selected
		assert.match(h.text(), /▸ alpha/); // the Thinking pane names the highlighted model too, so match the list row
		assert.match(h.text(), /◉ \d High/, "filtering keeps the chosen level");
		h.send(KEYS.backspace);
		assert.match(h.text(), /◉ \d High/, "backspace keeps the chosen level");
		h.send(KEYS.enter, KEYS.down); // close the filter; model pane: alpha → beta
		assert.match(h.text(), /▸ beta/);
		assert.match(h.text(), /◉ \d Medium/, "a different model gets its default");
		h.send(KEYS.enter, KEYS.enter); // Thinking pane, confirm
		assert.deepEqual(await pending, { ref: { provider: "test", id: "beta" }, thinking: "medium" });
	}
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA thinking preference tests passed.");
