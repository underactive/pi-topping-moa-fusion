import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

// Overview row indices — Load Roster, then proposers and the three required roles.
const ROW = { LOAD: 0, P1: 1, P2: 2, P3: 3, P4: 4, P5: 5, SYNTH: 6, IMPL: 7, VERIF: 8 };

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-model-picker-confirm-test-"));
const agentDir = path.join(tempRoot, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

try {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir, { recursive: true });

	const { showMoaModelPicker, preflightHighlights, skippedRosterSlots } = await import("../src/ui/moaModelPicker.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

	// `reasoning` drives the registry-derived thinking levels the picker offers,
	// so these carry it the way real Anthropic registry entries do.
	const models = [
		{ provider: "anthropic", id: "claude-haiku-4-5", reasoning: true },
		{ provider: "anthropic", id: "claude-opus-4-6", reasoning: true },
	];
	const registryOf = (list) => ({
		getAll: () => list,
		getAvailable: () => list,
		find: () => undefined,
		getRegisteredProviderIds: () => [],
	});
	// opus is the active model → the empty-slot highlight.
	const harness = (options = {}) => dialogHarness({ model: models[1], modelRegistry: registryOf(models), ...options });

	/** Overview navigation bound to a harness: the cursor starts on Load Roster and stays put across a slot commit or cancel. */
	const overview = (h) => {
		let cursor = 0;
		const move = (to) => {
			while (cursor < to) { h.send(KEYS.down); cursor++; }
			while (cursor > to) { h.send(KEYS.up); cursor--; }
		};
		return {
			move,
			// Open the slot at `row`, optionally filter (`/`, the text, Enter to close the filter),
			// move to the Thinking pane (Enter) and pick a level there ("high" = one step below the
			// medium default, "low" = one step above), then confirm (Enter).
			assign: (row, opts) => {
				const { filter, thinking } = typeof opts === "string" ? { filter: opts } : (opts ?? {});
				move(row);
				h.send(KEYS.enter);
				if (filter) h.send("/", filter, KEYS.enter);
				h.send(KEYS.enter);
				if (thinking) h.send(thinking === "high" ? KEYS.down : KEYS.up);
				h.send(KEYS.enter);
			},
			openCancel: (row) => {
				move(row);
				h.send(KEYS.enter, KEYS.escape);
			},
			/** Press the Start fan-out button, then come back to the rows. */
			start: () => h.send(KEYS.tab, KEYS.enter),
			backToRows: () => h.send(KEYS.tab),
		};
	};
	const begin = async (h, options) => {
		const pending = showMoaModelPicker(h.ctx, "medium", options);
		await h.mounted();
		// Wrapped: an async function returning the promise would adopt it, and wait for the result.
		return { pending };
	};

	// ---------------------------------------------------------------------
	// Journey 1: the overview opens with every slot `(none)` and Start blocked; a
	// mix of slot assignments, edit and cancel round-trips, Esc navigation, then
	// a successful start.
	// ---------------------------------------------------------------------
	{
		const h = harness();
		const { pending } = await begin(h);
		assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" });
		assert.match(h.text(), /PLAN MODE — CHOOSE HOW TO GENERATE THIS PLAN/);
		assert.match(h.text(), /Mixture of Agents Fusion/);
		h.send(KEYS.enter);

		const initial = h.text();
		assert.match(initial, /MOA FUSION PRE-FLIGHT/);
		const order = ["Load Roster", "PROPOSERS", "Proposer 1", "Proposer 2", "Proposer 3", "Proposer 4", "Proposer 5", "ROLES", "Synthesizer", "Implementer", "Verifier", "Start fan-out"];
		let previousPosition = -1;
		for (const label of order) {
			const position = initial.indexOf(label);
			assert.ok(position > previousPosition, `${label} must follow the preceding overview row`);
			previousPosition = position;
		}
		assert.match(h.row("Proposer 1"), /\(none\)/);
		assert.match(h.row("Verifier"), /\(none\)/);
		assert.doesNotMatch(initial, /thinking/, "unset slots must not show a thinking level");
		assert.match(h.row("Load Roster"), /▸/);
		assert.match(h.row("Load Roster"), /none saved/, "Load Roster is inert without rosters");
		assert.match(initial, /No rosters saved — add one in \/mf-plan-settings\./, "the hint says where rosters come from");
		assert.match(initial, /needs 2 more proposers, synthesizer, implementer, verifier/, "the status says what Start still needs");

		const nav = overview(h);
		// A blocked Start explains itself and stays on the overview.
		nav.start();
		assert.match(h.text(), /Start fan-out needs 2 more proposers, synthesizer, implementer, verifier\./);
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "activating a blocked Start must not leave the overview");
		nav.backToRows();

		// Enter on an empty Load Roster is a no-op.
		h.send(KEYS.enter);
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/);

		// Assign Proposer 1 (default highlight = opus) and confirm.
		nav.assign(ROW.P1);
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "confirming a slot returns to the overview");
		assert.match(h.row("Proposer 1"), /anthropic\/claude-opus-4-6 · thinking medium/);
		assert.match(h.row("Proposer 1"), /▸/, "cursor stays on the just-edited row");

		// Nonadjacent second proposer: skip Proposer 2, assign Proposer 3 (haiku).
		nav.assign(ROW.P3, "haiku");
		assert.match(h.row("Proposer 3"), /anthropic\/claude-haiku-4-5 · thinking medium/);
		assert.match(h.row("Proposer 2"), /\(none\)/, "Proposer 2 stays empty");

		// Required roles: synthesizer + implementer (repeat opus) + verifier.
		nav.assign(ROW.SYNTH);
		nav.assign(ROW.IMPL);
		nav.assign(ROW.VERIF, "haiku");
		assert.match(h.row("Synthesizer"), /anthropic\/claude-opus-4-6/);
		assert.match(h.row("Implementer"), /anthropic\/claude-opus-4-6/);
		assert.match(h.row("Verifier"), /anthropic\/claude-haiku-4-5/);
		assert.match(h.text(), /✓ 2 proposers \+ 3 roles/, "Start is enabled once requirements are met");

		// Edit round-trip and cancelled edits.
		nav.assign(ROW.P1, "haiku");
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/);
		assert.match(h.row("Proposer 3"), /anthropic\/claude-haiku-4-5/, "sibling slots stay put");
		nav.openCancel(ROW.P1);
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/, "cancelling an edit keeps the committed pick");
		nav.openCancel(ROW.P4);
		assert.match(h.row("Proposer 4"), /\(none\)/, "cancelling an empty slot leaves it unassigned");

		// Ctrl+C backs out of the slot picker as Esc does, and assigns nothing. The cursor is on Proposer 4.
		h.send(KEYS.enter, KEYS.ctrlC);
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "ctrl+c in the slot picker returns to the overview");
		assert.match(h.row("Proposer 4"), /\(none\)/, "and assigns nothing");
		assert.match(h.row("Proposer 4"), /▸/, "the cursor stays on the row");
		// On the overview it returns to the mode chooser, as Esc does.
		h.send(KEYS.ctrlC);
		assert.match(h.text(), /Single model/, "ctrl+c on the overview returns to the mode chooser");
		h.send(KEYS.enter);
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/);

		// Esc from the overview returns to the mode chooser; assignments persist.
		h.send(KEYS.escape);
		assert.match(h.text(), /Single model/);
		assert.doesNotMatch(h.text(), /MOA FUSION PRE-FLIGHT/);
		h.send(KEYS.enter);
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/, "assignments survive a trip to the mode chooser");

		overview(h).start();
		const result = await pending;
		assert.equal(result.mode, "moa");
		assert.deepEqual(result.proposers, [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		]);
		assert.deepEqual(result.proposerThinking, ["medium", "medium"]);
		assert.deepEqual(result.synthesizer, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.deepEqual(result.implementer, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.deepEqual(result.verifier, { provider: "anthropic", id: "claude-haiku-4-5" });
		assert.equal(result.synthesizerThinking, "medium");
		assert.equal(result.thinkingSelections["anthropic/claude-haiku-4-5"], "medium");
		assert.equal(result.thinkingSelections["anthropic/claude-opus-4-6"], "medium");
	}

	// ---------------------------------------------------------------------
	// Journey 2: readiness gating. One proposer plus all roles is not enough;
	// two proposers with any single required role missing is not enough.
	// ---------------------------------------------------------------------
	const assertNotReady = async (assignRows, expectMissing) => {
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		for (const row of assignRows) nav.assign(row);
		assert.match(h.text(), expectMissing, `expected the status to report ${expectMissing}`);
		nav.start();
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "a blocked Start must not finish the picker");
		nav.backToRows();
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	};
	await assertNotReady([ROW.P1, ROW.SYNTH, ROW.IMPL, ROW.VERIF], /needs 1 more proposer\b/);
	await assertNotReady([ROW.P1, ROW.P2, ROW.IMPL, ROW.VERIF], /needs synthesizer/);
	await assertNotReady([ROW.P1, ROW.P2, ROW.SYNTH, ROW.VERIF], /needs implementer/);
	await assertNotReady([ROW.P1, ROW.P2, ROW.SYNTH, ROW.IMPL], /needs verifier/);

	// ---------------------------------------------------------------------
	// Journey 3: sparse, out-of-order assignments compact into dense, slot-ordered
	// arrays, each model paired with its own thinking level.
	// ---------------------------------------------------------------------
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		nav.assign(ROW.P3, { filter: "haiku", thinking: "high" });
		nav.assign(ROW.P1, { filter: "opus", thinking: "low" });
		assert.match(h.row("Proposer 1"), /anthropic\/claude-opus-4-6 · thinking low/);
		assert.match(h.row("Proposer 3"), /anthropic\/claude-haiku-4-5 · thinking high/);
		assert.match(h.row("Proposer 2"), /\(none\)/);
		nav.assign(ROW.SYNTH);
		nav.assign(ROW.IMPL, "haiku");
		nav.assign(ROW.VERIF, "opus");
		nav.start();
		const sparse = await pending;
		assert.deepEqual(sparse.proposers, [
			{ provider: "anthropic", id: "claude-opus-4-6" },
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		]);
		assert.deepEqual(sparse.proposerThinking, ["low", "high"]);
		assert.deepEqual(sparse.implementer, { provider: "anthropic", id: "claude-haiku-4-5" });
		assert.deepEqual(sparse.verifier, { provider: "anthropic", id: "claude-opus-4-6" });
	}

	// ---------------------------------------------------------------------
	// Journey 3c: the panel-dependence warning uses the extension's wording, and
	// never blocks Start.
	// ---------------------------------------------------------------------
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		nav.assign(ROW.P1);
		nav.assign(ROW.P2);
		assert.match(h.text(), /proposer slots share a model/, "the duplicate-model warning shows once two slots share a model");
		assert.match(h.text(), /not independent/);
		nav.assign(ROW.SYNTH);
		nav.assign(ROW.IMPL);
		nav.assign(ROW.VERIF);
		assert.match(h.text(), /✓ 2 proposers \+ 3 roles/);
		nav.start();
		assert.equal((await pending).mode, "moa", "the warning must not block Start");
	}
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		nav.assign(ROW.P1, "opus");
		nav.assign(ROW.P2, "haiku");
		assert.match(h.text(), /share one provider/, "the same-provider warning shows for distinct models on one provider");
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}
	{
		const diverse = [...models, { provider: "openai", id: "gpt-5", reasoning: true }];
		const h = dialogHarness({ model: diverse[1], modelRegistry: registryOf(diverse) });
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		nav.assign(ROW.P1, "opus");
		nav.assign(ROW.P2, "gpt");
		assert.doesNotMatch(h.text(), /share a model|share one provider/, "distinct models on two providers raise no warning");
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}

	// ---------------------------------------------------------------------
	// Journey 3d: Backspace or Delete returns an assigned slot to `(none)`.
	// ---------------------------------------------------------------------
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		assert.match(h.text(), /⌫ clear/, "the legend advertises the clear key");
		const nav = overview(h);
		nav.assign(ROW.P1, { filter: "haiku", thinking: "high" });
		nav.assign(ROW.P2, "opus");
		nav.assign(ROW.P3, { filter: "haiku", thinking: "low" });
		nav.assign(ROW.SYNTH, "haiku");
		nav.assign(ROW.IMPL);
		nav.assign(ROW.VERIF);
		assert.match(h.text(), /✓ 3 proposers \+ 3 roles/);

		nav.move(ROW.P1);
		h.send(KEYS.backspace);
		assert.match(h.row("Proposer 1"), /\(none\)/, "backspace clears the focused slot");
		assert.match(h.row("Proposer 1"), /▸/, "the cursor stays on the cleared row");
		assert.match(h.row("Proposer 2"), /anthropic\/claude-opus-4-6/, "clearing leaves sibling slots alone");
		assert.match(h.text(), /✓ 2 proposers \+ 3 roles/, "two proposers remain, so Start stays enabled");

		nav.move(ROW.SYNTH);
		h.send(KEYS.delete);
		assert.match(h.row("Synthesizer"), /\(none\)/, "delete clears the focused slot");
		assert.match(h.text(), /needs synthesizer/);

		// Clearing an empty slot or Load Roster changes nothing.
		nav.move(ROW.P4);
		h.send(KEYS.backspace);
		nav.move(ROW.LOAD);
		h.send(KEYS.backspace);
		assert.match(h.row("Proposer 3"), /anthropic\/claude-haiku-4-5 · thinking low/);
		assert.match(h.text(), /needs synthesizer/);

		// The cleared synthesizer re-opens on the default highlight (opus), not the haiku it held.
		nav.assign(ROW.SYNTH);
		assert.match(h.row("Synthesizer"), /anthropic\/claude-opus-4-6/, "a cleared slot re-opens as empty");
		nav.start();
		const cleared = await pending;
		assert.deepEqual(cleared.proposers, [
			{ provider: "anthropic", id: "claude-opus-4-6" },
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		]);
		assert.deepEqual(cleared.proposerThinking, ["medium", "low"]);
	}

	// ---------------------------------------------------------------------
	// Journey 4: saved configuration only seeds highlights — the overview still
	// opens with every slot `(none)`, and Start stays blocked until confirmed.
	// ---------------------------------------------------------------------
	mkdirSync(path.join(agentDir, "mf-plan"), { recursive: true });
	writeFileSync(
		path.join(agentDir, "mf-plan", "settings.json"),
		JSON.stringify({
			mode: "moa",
			proposers: [
				{ provider: "anthropic", id: "claude-haiku-4-5" },
				{ provider: "anthropic", id: "claude-opus-4-6" },
			],
			synthesizer: { provider: "anthropic", id: "claude-opus-4-6" },
			implementer: { provider: "anthropic", id: "claude-opus-4-6" },
			verifier: { provider: "anthropic", id: "claude-opus-4-6" },
			thinkingOverrides: {},
		}),
		"utf-8",
	);
	{
		const { loadMoaConfig } = await import("../src/config/settings.ts");
		const highlights = preflightHighlights(loadMoaConfig(), models[1]);
		assert.deepEqual(highlights.map((slot) => slot.ref.id), [
			"claude-haiku-4-5", "claude-opus-4-6", "claude-opus-4-6", "claude-opus-4-6", "claude-opus-4-6",
			"claude-opus-4-6", "claude-opus-4-6", "claude-opus-4-6",
		], "saved slots highlight their model; the rest highlight the active model");

		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		for (const label of ["Proposer 1", "Proposer 2", "Proposer 3", "Synthesizer", "Implementer", "Verifier"]) {
			assert.match(h.row(label), /\(none\)/, `saved config must leave ${label} unassigned`);
		}
		assert.match(h.text(), /needs 2 more proposers, synthesizer, implementer, verifier/, "saved config must not satisfy readiness");
		const nav = overview(h);
		nav.assign(ROW.P1);
		assert.match(h.row("Proposer 1"), /anthropic\/claude-haiku-4-5/, "the empty slot's highlight comes from the saved slot");
		nav.assign(ROW.P2);
		assert.match(h.row("Proposer 2"), /anthropic\/claude-opus-4-6/);
		nav.assign(ROW.SYNTH);
		nav.assign(ROW.IMPL);
		nav.assign(ROW.VERIF);
		nav.start();
		assert.deepEqual((await pending).proposers[0], { provider: "anthropic", id: "claude-haiku-4-5" });
	}
	rmSync(path.join(agentDir, "mf-plan"), { recursive: true, force: true });

	// ---------------------------------------------------------------------
	// Journey 5: single-model path resolves immediately, no overview.
	// ---------------------------------------------------------------------
	{
		const h = harness();
		const { pending } = await begin(h);
		assert.doesNotMatch(h.text(), /MOA FUSION PRE-FLIGHT/);
		h.send(KEYS.down, KEYS.enter);
		assert.deepEqual(await pending, { mode: "single" });
	}
	assert.deepEqual(await showMoaModelPicker({ hasUI: false, mode: "tui" }, "medium"), { mode: "single" }, "no UI means the single model runs");

	// ---------------------------------------------------------------------
	// Journey 5b: Load Roster applies a saved roster wholesale.
	// ---------------------------------------------------------------------
	const seedSettings = (rosters) => {
		mkdirSync(path.join(agentDir, "mf-plan"), { recursive: true });
		writeFileSync(
			path.join(agentDir, "mf-plan", "settings.json"),
			JSON.stringify({ mode: "moa", proposers: [], thinkingOverrides: {}, rosters }),
			"utf-8",
		);
	};
	const haikuRef = { provider: "anthropic", id: "claude-haiku-4-5" };
	const opusRef = { provider: "anthropic", id: "claude-opus-4-6" };
	const team1 = {
		name: "team1",
		proposers: [
			{ ref: haikuRef, thinking: "high" },
			{ ref: opusRef, thinking: "low" },
		],
		synthesizer: { ref: opusRef, thinking: "high" },
		implementer: { ref: opusRef, thinking: "medium" },
		verifier: { ref: haikuRef, thinking: "off" },
	};
	seedSettings([team1]);
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		assert.match(h.row("Load Roster"), /1 saved/);
		h.send(KEYS.enter); // the roster list
		const list = h.text();
		assert.match(list, /LOAD ROSTER/);
		assert.match(list, /team1/);
		// The row cuts the summary to fit; the hint below it carries all of it, wrapped.
		assert.match(h.flat(), /team1: P: claude-haiku-4-5, claude-opus-4-6 · S: claude-opus-4-6 · I: claude-opus-4-6 · V: claude-haiku-4-5/);
		assert.match(list, /enter load/);
		h.send(KEYS.enter); // load team1 → back to the overview
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "loading a roster returns to the overview");
		assert.match(h.row("Proposer 1"), /claude-haiku-4-5 · thinking high/);
		assert.match(h.row("Proposer 2"), /claude-opus-4-6 · thinking low/);
		assert.match(h.row("Proposer 3"), /\(none\)/, "the roster's two proposers leave slots 3-5 empty");
		assert.match(h.row("Synthesizer"), /claude-opus-4-6 · thinking high/);
		assert.match(h.row("Implementer"), /claude-opus-4-6 · thinking medium/);
		assert.match(h.row("Verifier"), /claude-haiku-4-5 · thinking off/);
		assert.match(h.text(), /✓ 2 proposers \+ 3 roles/, "a loaded roster satisfies readiness");
		assert.match(h.row("Load Roster"), /▸/, "a complete roster leaves the focus on Load Roster, not the action bar");
		h.send(KEYS.tab, KEYS.enter); // Tab to the action bar, Start fan-out
		const result = await pending;
		assert.equal(result.mode, "moa");
		assert.deepEqual(result.proposers, [haikuRef, opusRef]);
		assert.deepEqual(result.proposerThinking, ["high", "low"]);
		assert.deepEqual(result.synthesizer, opusRef);
		assert.deepEqual(result.implementer, opusRef);
		assert.deepEqual(result.verifier, haikuRef);
		assert.equal(result.synthesizerThinking, "high");
		assert.equal(result.implementerThinking, "medium");
		assert.equal(result.verifierThinking, "off");
		// thinkingSelections is keyed per model with the last applied slot winning.
		assert.equal(result.thinkingSelections["anthropic/claude-haiku-4-5"], "off");
		assert.equal(result.thinkingSelections["anthropic/claude-opus-4-6"], "medium");
	}

	// A roster whose verifier model is no longer callable: the slot stays empty,
	// the note names the skipped model, and Start reads its remaining need.
	const ghost = { ...team1, name: "ghost", verifier: { ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" } };
	assert.deepEqual(skippedRosterSlots(ghost, models), ["Verifier"]);
	seedSettings([ghost]);
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter, KEYS.enter, KEYS.enter); // overview → roster list → load ghost
		assert.match(h.row("Verifier"), /\(none\)/, "an unavailable roster model leaves its slot empty");
		assert.match(h.row("Proposer 1"), /claude-haiku-4-5/);
		assert.match(h.text(), /Roster ghost: skipped gpt-gone — model not available/);
		assert.match(h.text(), /needs verifier/);
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}

	// Esc from the roster list returns to the overview with manual assignments
	// intact, and a roster with no callable model cannot be loaded.
	seedSettings([
		{ ...team1, name: "alive" },
		{
			name: "unavailable",
			proposers: [
				{ ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" },
				{ ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" },
			],
			synthesizer: { ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" },
			implementer: { ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" },
			verifier: { ref: { provider: "openai", id: "gpt-gone" }, thinking: "off" },
		},
	]);
	{
		const h = harness();
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const nav = overview(h);
		nav.assign(ROW.P1, "haiku");
		nav.move(ROW.LOAD);
		h.send(KEYS.enter);
		const list = h.text();
		assert.ok(list.indexOf("alive") >= 0 && list.indexOf("unavailable") > list.indexOf("alive"), "rosters list by name");
		h.send(KEYS.down);
		assert.match(h.text(), /unavailable has no model pi can run here\./);
		h.send(KEYS.enter); // swallowed: nothing to load
		assert.match(h.text(), /LOAD ROSTER/, "a roster with no callable model does not load");
		h.send(KEYS.escape);
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "Esc returns to the overview");
		assert.match(h.row("Proposer 1"), /claude-haiku-4-5/, "manual assignments survive the roster-screen round trip");
		assert.match(h.row("Proposer 2"), /\(none\)/);
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}
	rmSync(path.join(agentDir, "mf-plan"), { recursive: true, force: true });

	// ---------------------------------------------------------------------
	// Journey 6: at 80x24 every row and the buttons stay on screen.
	// ---------------------------------------------------------------------
	{
		const h = harness({ rows: 24, columns: 80 });
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		const lines = h.lines(80);
		assert.ok(lines.length <= 24, `the overview fits 24 rows, drew ${lines.length}`);
		for (const label of ["Load Roster", "Proposer 1", "Proposer 5", "Synthesizer", "Verifier"]) assert.ok(h.row(label, 80));
		assert.match(lines.join("\n"), /Start fan-out\s+Back/);
		const nav = overview(h);
		nav.assign(ROW.P1);
		assert.ok(h.lines(80).length <= 24, "the slot picker fits 24 rows too");
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}

	// ---------------------------------------------------------------------
	// Journey 7: at 80 columns a long provider/id ref gives up its provider, never
	// the model name or the thinking level.
	// ---------------------------------------------------------------------
	{
		const longModels = [
			{ provider: "some-very-long-provider-name", id: "claude-opus-4-6", reasoning: true },
			{ provider: "anthropic", id: "claude-haiku-4-5", reasoning: true },
		];
		const h = dialogHarness({ rows: 24, columns: 80, model: longModels[1], modelRegistry: registryOf(longModels) });
		const { pending } = await begin(h);
		h.send(KEYS.enter);
		overview(h).assign(ROW.P1, "opus");
		const row = h.row("Proposer 1", 80);
		assert.match(row, /claude-opus-4-6 · thinking medium ›/, "the model name and the level survive");
		assert.doesNotMatch(row, /some-very-long/, "the provider gives way first");
		h.send(KEYS.escape, KEYS.escape);
		await pending;
	}

	// ---------------------------------------------------------------------
	// Journey 8: the pre-flight follows the user's pi keybindings. Rebound move and
	// confirm keys work, the defaults they replaced do nothing, and the key rows
	// name the user's keys.
	// ---------------------------------------------------------------------
	{
		const h = harness({ keybindings: { "tui.select.up": "ctrl+p", "tui.select.down": "ctrl+n", "tui.select.confirm": "ctrl+s" } });
		const { pending } = await begin(h);
		assert.match(h.flat(), /ctrl\+p\/ctrl\+n move · ctrl\+s select/, "the mode chooser names the rebound keys");
		h.send(KEYS.enter);
		assert.doesNotMatch(h.text(), /MOA FUSION PRE-FLIGHT/, "Enter no longer selects");
		h.send("\u0013"); // ctrl+s
		assert.match(h.text(), /MOA FUSION PRE-FLIGHT/, "ctrl+s selects");
		assert.match(h.flat(), /ctrl\+p\/ctrl\+n move · ctrl\+s choose model/);
		h.send(KEYS.down);
		assert.match(h.row("Load Roster"), /▸/, "Down no longer moves");
		h.send("\u000e"); // ctrl+n
		assert.match(h.row("Proposer 1"), /▸/, "ctrl+n moves down");
		h.send("\u0010"); // ctrl+p
		assert.match(h.row("Load Roster"), /▸/, "ctrl+p moves up");
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, undefined);
	}

	console.log("MoA pre-flight tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
