import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// MoaModelPickerComponent uses TypeScript parameter properties, which Node's
// strip-only type-stripping cannot parse — run under the TS transform.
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
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const BACKSPACE = "\u007f";
const POINTER = ">";

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-model-picker-suggestion-test-"));
const agentDir = path.join(tempRoot, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousStdoutRows = process.stdout.rows;

try {
	process.stdout.rows = 40;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir, { recursive: true });

	const { showMoaModelPicker } = await import("../src/ui/moaModelPicker.ts");
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	const { visibleWidth } = await import("@earendil-works/pi-tui");

	initTheme(undefined, false);

	const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
	const tui = { requestRender() {} };
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: true };
	const opus = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
	const models = [haiku, opus];

	const WIDTH = 96;
	const assertWithinWidth = (lines) => {
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= WIDTH, `rendered line exceeds ${WIDTH} columns: ${visibleWidth(line)}`);
		}
	};

	const makePickerCtx = (drive, notifications = []) => ({
		hasUI: true,
		mode: "tui",
		model: opus,
		modelRegistry: {
			getAll: () => models,
			getAvailable: () => models,
			find: () => undefined,
			getRegisteredProviderIds: () => [],
		},
		ui: {
			notify: (message) => { notifications.push(message); },
			custom: (factory) => {
				let settle;
				const closed = new Promise((resolve) => { settle = resolve; });
				const component = factory(tui, theme, {}, (value) => settle(value));
				drive(component, (value) => settle(value));
				return closed;
			},
		},
	});
	const makeViews = (component) => ({
		text: () => component.render(WIDTH).join("\n"),
		// The frame rows joined by spaces, for text that wraps across rows.
		flat: () => component.render(WIDTH).map((line) => line.slice(1, -1)).join(" ").replace(/\s+/g, " "),
		lines: () => component.render(WIDTH),
		// The slot row for a label; the note row may name a slot too ("skipped Proposer 2"), so skip it.
		rowFor: (label) => {
			const line = component.render(WIDTH).find((l) => l.includes(label) && !/classifier rated/.test(l));
			assert.ok(line, `no rendered row containing ${JSON.stringify(label)}`);
			return line;
		},
	});

	const slot = (ref, thinking) => ({ ref: { provider: ref.provider, id: ref.id }, thinking });
	const cheap = {
		name: "cheap",
		proposers: [slot(haiku, "medium"), slot(opus, "high")],
		synthesizer: slot(opus, "high"),
		implementer: slot(opus, "medium"),
		verifier: slot(haiku, "off"),
	};

	// ---------------------------------------------------------------------
	// A complete suggested roster: the overview opens pre-filled, says why,
	// lands the cursor on Start, and every slot is still editable.
	// ---------------------------------------------------------------------
	{
		const notifications = [];
		const result = await showMoaModelPicker(makePickerCtx((component) => {
			const { text, lines, rowFor } = makeViews(component);
			assert.match(text(), /Mixture of Agents/, "the mode screen still comes first");
			component.handleInput(ENTER);

			const overview = text();
			assertWithinWidth(lines());
			assert.match(overview, /MoA Fusion Pre-flight/);
			assert.match(overview, /Pre-filled roster cheap: classifier rated this request SIMPLE \(91%\)/);
			assert.ok(overview.indexOf("Pre-filled roster") < overview.indexOf("Load Roster"), "the note sits above the slot rows");
			assert.match(rowFor("Proposer 1"), /anthropic\/claude-haiku-4-5 · thinking: medium/);
			assert.match(rowFor("Proposer 2"), /anthropic\/claude-opus-4-6 · thinking: high/);
			assert.match(rowFor("Proposer 3"), /\(none\)/);
			assert.match(rowFor("Synthesizer"), /anthropic\/claude-opus-4-6 · thinking: high/);
			assert.match(rowFor("Implementer"), /anthropic\/claude-opus-4-6 · thinking: medium/);
			assert.match(rowFor("Verifier"), /anthropic\/claude-haiku-4-5 · thinking: off/);
			assert.match(rowFor("Start fan-out"), new RegExp(POINTER), "a complete suggestion lands on Start");
			assert.doesNotMatch(rowFor("Start fan-out"), /needs/);

			// The suggestion is an ordinary assignment: clear the verifier, Start waits again.
			component.handleInput(UP); // Verifier
			component.handleInput(BACKSPACE);
			assert.match(rowFor("Verifier"), /\(none\)/);
			assert.match(rowFor("Start fan-out"), /needs verifier/);
			// Reassign it from the slot picker (default highlight is the active model, opus).
			component.handleInput(ENTER);
			component.handleInput(ENTER);
			assert.match(rowFor("Verifier"), /anthropic\/claude-opus-4-6 · thinking: medium/);
			component.handleInput(DOWN); // Start
			component.handleInput(ENTER);
		}, notifications), "medium", {
			suggestion: { tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap },
		});
		assert.equal(result?.mode, "moa");
		assert.deepEqual(result.proposers, [{ provider: "anthropic", id: "claude-haiku-4-5" }, { provider: "anthropic", id: "claude-opus-4-6" }]);
		assert.deepEqual(result.proposerThinking, ["medium", "high"]);
		assert.deepEqual(result.synthesizer, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.equal(result.synthesizerThinking, "high");
		assert.deepEqual(result.verifier, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.equal(result.verifierThinking, "medium");
		// The per-model thinking map records the last level applied for a model, the
		// same as Load Roster: haiku's last slot was the verifier at `off`, opus's
		// last commit was the re-picked verifier at `medium`.
		assert.deepEqual(result.thinkingSelections, { "anthropic/claude-haiku-4-5": "off", "anthropic/claude-opus-4-6": "medium" });
		assert.deepEqual(notifications, [], "pre-filling never toasts; the note row carries the information");
	}

	// ---------------------------------------------------------------------
	// A suggested roster with an unavailable model: the slot stays empty, the
	// note says which, Start waits, and the cursor starts at the top.
	// ---------------------------------------------------------------------
	{
		const notifications = [];
		const partial = { ...cheap, name: "mixed", proposers: [slot(haiku, "medium"), slot({ provider: "google", id: "gemini-3-pro" }, "medium")] };
		const result = await showMoaModelPicker(makePickerCtx((component) => {
			const { flat, rowFor } = makeViews(component);
			component.handleInput(ENTER);
			assert.match(flat(), /Pre-filled roster mixed: classifier rated this request MEDIUM \(64%\) · skipped Proposer 2 — model not available/);
			assert.match(rowFor("Proposer 1"), /anthropic\/claude-haiku-4-5/);
			assert.match(rowFor("Proposer 2"), /\(none\)/);
			assert.match(rowFor("Start fan-out"), /needs 1 more proposer/);
			assert.match(rowFor("Load Roster"), new RegExp(POINTER), "an incomplete suggestion starts at the top");
			component.handleInput(ESCAPE);
			component.handleInput(ESCAPE);
		}, notifications), "medium", {
			suggestion: { tier: "MEDIUM", confidence: 0.64, model: "typesafe/jev-latest", roster: partial },
		});
		assert.equal(result, undefined);
		assert.deepEqual(notifications, []);
	}

	// ---------------------------------------------------------------------
	// A verdict with no mapped roster only informs; nothing is assigned.
	// ---------------------------------------------------------------------
	{
		const result = await showMoaModelPicker(makePickerCtx((component) => {
			const { flat, rowFor } = makeViews(component);
			component.handleInput(ENTER);
			assert.match(flat(), /classifier rated this request COMPLEX \(80%\) · no roster is mapped to COMPLEX in \/mf-plan-settings/);
			assert.match(rowFor("Proposer 1"), /\(none\)/);
			assert.match(rowFor("Verifier"), /\(none\)/);
			assert.match(rowFor("Load Roster"), new RegExp(POINTER));
			component.handleInput(ESCAPE);
			component.handleInput(ESCAPE);
		}), "medium", {
			suggestion: { tier: "COMPLEX", confidence: 0.8, model: "typesafe/jev-latest" },
		});
		assert.equal(result, undefined);
	}

	// ---------------------------------------------------------------------
	// No suggestion: no note row, the overview is unchanged.
	// ---------------------------------------------------------------------
	{
		const result = await showMoaModelPicker(makePickerCtx((component) => {
			const { text, rowFor } = makeViews(component);
			component.handleInput(ENTER);
			assert.doesNotMatch(text(), /classifier rated/);
			assert.match(rowFor("Load Roster"), new RegExp(POINTER));
			component.handleInput(ESCAPE);
			component.handleInput(ESCAPE);
		}), "medium");
		assert.equal(result, undefined);
	}

	// ---------------------------------------------------------------------
	// Short terminals: the note participates in the windowed overview and the
	// selected Start row stays visible.
	// ---------------------------------------------------------------------
	{
		process.stdout.rows = 12;
		try {
			const result = await showMoaModelPicker(makePickerCtx((component) => {
				const { lines, text } = makeViews(component);
				component.handleInput(ENTER);
				const compact = lines();
				assert.ok(compact.length <= Math.floor(12 * 0.7), `compact overview must fit the viewport, got ${compact.length} rows`);
				assert.match(text(), /Start fan-out/, "the selected Start row stays in the window");
				component.handleInput(ESCAPE);
				component.handleInput(ESCAPE);
			}), "medium", {
				suggestion: { tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap },
			});
			assert.equal(result, undefined);
		} finally {
			process.stdout.rows = 40;
		}
	}
} finally {
	process.stdout.rows = previousStdoutRows;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA model picker suggestion tests passed.");
