import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-model-picker-suggestion-test-"));
const agentDir = path.join(tempRoot, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

try {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir, { recursive: true });

	const { showMoaModelPicker } = await import("../src/ui/moaModelPicker.ts");
	const { loadMoaConfig, saveMoaConfig } = await import("../src/config/settings.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

	const haiku = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: true };
	const opus = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
	const models = [haiku, opus];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		find: () => undefined,
		getRegisteredProviderIds: () => [],
	};
	const harness = (size) => dialogHarness({ ...size, model: opus, modelRegistry: registry });
	const begin = async (h, suggestion) => {
		const pending = showMoaModelPicker(h.ctx, "medium", { suggestion });
		await h.mounted();
		assert.match(h.text(), /Mixture of Agents/, "the mode screen still comes first");
		h.send(KEYS.enter);
		// Wrapped: an async function returning the promise would adopt it, and wait for the result.
		return { pending };
	};

	const slot = (ref, thinking) => ({ ref: { provider: ref.provider, id: ref.id }, thinking });
	const cheap = {
		name: "cheap",
		proposers: [slot(haiku, "medium"), slot(opus, "high")],
		synthesizer: slot(opus, "high"),
		implementer: slot(opus, "medium"),
		verifier: slot(haiku, "off"),
	};
	const partial = { ...cheap, name: "mixed", proposers: [slot(haiku, "medium"), slot({ provider: "google", id: "gemini-3-pro" }, "medium")] };
	// A suggestion names one of the saved rosters (resolveTierRoster reads them), so both are saved.
	saveMoaConfig({ ...loadMoaConfig(), rosters: [cheap, partial] });

	// A complete suggested roster: the overview opens pre-filled, says why, and every slot is still editable.
	{
		const h = harness();
		const { pending } = await begin(h, { tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap });
		const overview = h.text();
		assert.match(overview, /MOA FUSION PRE-FLIGHT/);
		assert.match(overview, /Pre-filled roster cheap: classifier rated this request SIMPLE \(91%\)/);
		assert.ok(overview.indexOf("Pre-filled roster") < overview.indexOf("Load Roster"), "the note sits above the slot rows");
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5 · thinking medium/);
		assert.match(h.row("Proposer 2"), /anthropic\/claude-opus-4-6 · thinking high/);
		assert.match(h.row("Proposer 3"), /\(none\)/);
		assert.match(h.row("Synthesizer"), /anthropic\/claude-opus-4-6 · thinking high/);
		assert.match(h.row("Implementer"), /anthropic\/claude-opus-4-6 · thinking medium/);
		assert.match(h.row("Verifier"), /anthropic\/claude-haiku-4-5 · thinking off/);
		assert.match(overview, /✓ 2 proposers \+ 3 roles/, "a complete suggestion satisfies readiness");
		assert.equal(h.notifications.length, 0, "pre-filling never toasts; the note carries the information");

		// The suggestion is an ordinary assignment: clear the verifier, Start waits again.
		for (let i = 0; i < 8; i++) h.send(KEYS.down); // Verifier
		h.send(KEYS.backspace);
		assert.match(h.row("Verifier"), /\(none\)/);
		assert.match(h.text(), /needs verifier/);
		// Reassign it from the slot picker (the highlight is the active model, opus): Enter opens
		// the picker, Enter moves to the Thinking pane, Enter confirms.
		h.send(KEYS.enter, KEYS.enter, KEYS.enter);
		assert.match(h.row("Verifier"), /anthropic\/claude-opus-4-6 · thinking medium/);
		h.send(KEYS.tab, KEYS.enter); // Start fan-out
		const result = await pending;
		assert.equal(result?.mode, "moa");
		assert.deepEqual(result.proposers, [{ provider: "anthropic", id: "claude-haiku-4-5" }, { provider: "anthropic", id: "claude-opus-4-6" }]);
		assert.deepEqual(result.proposerThinking, ["medium", "high"]);
		assert.deepEqual(result.synthesizer, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.equal(result.synthesizerThinking, "high");
		assert.deepEqual(result.verifier, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.equal(result.verifierThinking, "medium");
		assert.deepEqual(result.thinkingSelections, { "anthropic/claude-haiku-4-5": "medium", "anthropic/claude-opus-4-6": "medium" });
	}

	// A suggested roster with an unavailable model: the slot stays empty, the note says which, Start waits.
	{
		const h = harness();
		const { pending } = await begin(h, { tier: "MEDIUM", confidence: 0.64, model: "typesafe/jev-latest", roster: partial });
		assert.match(h.flat(), /Pre-filled roster mixed: classifier rated this request MEDIUM \(64%\) · skipped Proposer 2 — model not available/);
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/);
		assert.match(h.row("Proposer 2"), /\(none\)/);
		assert.match(h.text(), /needs 1 more proposer/);
		assert.match(h.row("Load Roster"), /▸/, "the cursor starts at the top");
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// A verdict with no mapped roster only informs; nothing is assigned.
	{
		const h = harness();
		const { pending } = await begin(h, { tier: "COMPLEX", confidence: 0.8, model: "typesafe/jev-latest" });
		assert.match(h.flat(), /classifier rated this request COMPLEX \(80%\) · no roster is mapped to COMPLEX in \/mf-plan-settings/);
		assert.match(h.row("Proposer 1"), /\(none\)/);
		assert.match(h.row("Verifier"), /\(none\)/);
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// No suggestion: no note, the overview is unchanged.
	{
		const h = harness();
		const { pending } = await begin(h, undefined);
		assert.doesNotMatch(h.text(), /classifier rated/);
		assert.match(h.row("Load Roster"), /▸/);
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	}

	// At 80x24 the note moves into the hint area, and the overview still fits with every row.
	{
		const h = harness({ rows: 24, columns: 80 });
		const { pending } = await begin(h, { tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap });
		const lines = h.lines(80);
		assert.ok(lines.length <= 24, `the overview fits 24 rows, drew ${lines.length}`);
		const frame = lines.join("\n");
		assert.match(frame, /┃ Pre-filled roster cheap: classifier rated this request SIMPLE \(91%\)/, "the note shows in the hint area");
		assert.match(frame, /Start fan-out\s+Back/);
		h.send(KEYS.down);
		assert.doesNotMatch(h.text(80), /Pre-filled roster/, "the next key gives the hint area back to the rows");
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	}
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA model picker suggestion tests passed.");
