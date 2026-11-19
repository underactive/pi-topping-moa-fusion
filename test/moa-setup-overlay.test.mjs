import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-setup-overlay-test-"));
const agentDir = path.join(tempRoot, "agent");
const agentsDir = path.join(agentDir, "agents");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

try {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		path.join(agentsDir, "moa-explore.md"),
		"---\nname: moa-explore\ndescription: recon\ntools: read\nmodel: claude-haiku-4-5\nthinking: off\n---\n\nBody.\n",
		"utf8",
	);
	writeFileSync(
		path.join(agentsDir, "mf-plan.md"),
		"---\nname: mf-plan\ndescription: planner\ntools: read\nmodel: claude-opus-4-6\n---\n\nBody.\n",
		"utf8",
	);

	const { showMoaSetup } = await import("../src/ui/moaSetupOverlay.ts");
	const { loadMoaConfig, saveMoaConfig } = await import("../src/config/settings.ts");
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
	const down = (h, n) => { for (let i = 0; i < n; i++) h.send(KEYS.down); };
	const up = (h, n) => { for (let i = 0; i < n; i++) h.send(KEYS.up); };

	// Journey 1: overview → explore slot round-trip → confirm → cheap/fast → agent
	// rosters (the roster manager, Back) → reopened overview keeps the draft →
	// toggle auto resolve → save.
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" });
		const overview = h.text();
		assert.match(overview, /MOA FUSION SETTINGS — CONFIGURE AGENTS AND ROSTERS/);
		assert.match(overview, /PLANNING SUBAGENTS/);
		assert.match(overview, /explore agent/);
		// mf-plan follows the session model at runtime, so it has no settings slot.
		assert.doesNotMatch(overview, /plan agent/);
		assert.match(overview, /MODEL ROLES/);
		assert.match(overview, /cheap\/fast agent/);
		assert.match(overview, /ROSTERS/);
		assert.match(h.row("agent rosters"), /0 configured/);
		assert.match(overview, /OPTIONS/);
		assert.match(h.row("max concurrent agents"), /‹ 1 ›/);
		// Heading rows, not substrings: the title says "ROSTERS" too.
		const headings = h.lines().map((line) => line.replace(/^▌/, "").trim()).filter((line) => /^[A-Z][A-Z ]+$/.test(line));
		assert.deepEqual(
			headings,
			["PLANNING SUBAGENTS", "MODEL ROLES", "ROSTERS", "OPTIONS", "DECISION CLASSIFIER"],
			"sections render in order: planning subagents, model roles, rosters, options, decision classifier",
		);
		// Per-role MoA slots are gone — rosters replaced them.
		assert.doesNotMatch(overview, /proposing agent|synthesizing agent|implementing agent|verifying agent/);
		// A bare frontmatter id resolves to the fully-qualified registry model.
		assert.match(h.row("explore agent"), /anthropic\/claude-haiku-4-5 \(thinking: off\)/);

		// Enter on the first row opens the explore agent's picker, with the extension's guidance.
		h.send(KEYS.enter);
		const slotView = h.text();
		assert.match(slotView, /EXPLORE AGENT — FAST CODEBASE RECON/);
		assert.match(slotView, /Runs high-volume file reads and greps/);
		assert.match(slotView, /not deep reasoning/);
		assert.match(slotView, /─ Model ─/);
		assert.match(slotView, /─ Thinking ─/);
		// Escape returns to the overview instead of cancelling the dialog.
		h.send(KEYS.escape);
		assert.match(h.text(), /PLANNING SUBAGENTS/);
		// Reopen and confirm the highlighted model + thinking level (Enter to the Thinking pane, Enter).
		h.send(KEYS.enter, KEYS.enter, KEYS.enter);
		assert.match(h.text(), /PLANNING SUBAGENTS/, "confirming a slot returns to the overview");

		// cheap/fast agent: confirm the highlighted (active) model.
		h.send(KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter);
		assert.match(h.row("cheap/fast agent"), /anthropic\/claude-opus-4-6/);

		// max concurrent agents: cycle to 3 before the roster round trip.
		down(h, 4);
		h.send(KEYS.right, KEYS.right);
		assert.match(h.row("max concurrent agents"), /‹ 3 ›/);

		// agent rosters row → hands off to the roster manager (its own dialog); Back returns.
		up(h, 3);
		h.send(KEYS.enter);
		await h.mounted({ next: true });
		assert.equal(h.mounts.length, 2, "the roster manager is its own dialog");
		const rosterList = h.text();
		assert.match(rosterList, /MOA FUSION: AGENT ROSTERS/);
		assert.match(rosterList, /Create roster/);
		assert.match(rosterList, /Back/);
		h.send(KEYS.escape);
		await h.mounted({ next: true });
		const reopened = h.text();
		assert.match(reopened, /PLANNING SUBAGENTS/, "the settings dialog reopens after the roster manager");
		assert.match(h.row("max concurrent agents"), /‹ 3 ›/, "a value changed before the roster round trip survives it");
		assert.match(h.row("cheap\/fast agent"), /anthropic\/claude-opus-4-6/, "a slot picked before the round trip survives it");

		// auto resolve conflicts: toggle on, then Save and Close.
		down(h, 3);
		h.send(KEYS.space);
		assert.match(h.row("auto resolve conflicts"), /\bon\b/);
		h.send(KEYS.tab, KEYS.enter);
		assert.equal(await pending, true);

		const saved = loadMoaConfig();
		assert.deepEqual(saved.cheap, { provider: "anthropic", id: "claude-opus-4-6" });
		assert.equal(saved.synthesizer, undefined);
		assert.equal(saved.implementer, undefined);
		assert.equal(saved.verifier, undefined);
		assert.deepEqual(saved.proposers, []);
		assert.deepEqual(saved.rosters, []);
		assert.equal(saved.autoResolveConflicts, true);
		assert.equal(saved.maxConcurrentAgents, 3, "max concurrent agents staged before the roster round trip persists");
		assert.equal(saved.agentDefaultsConfigured, true, "saving clears the first-run gate");

		const explore = readFileSync(path.join(agentsDir, "moa-explore.md"), "utf8");
		assert.match(explore, /^model: anthropic\/claude-haiku-4-5$/m);
		assert.match(explore, /^thinking: off$/m);
		assert.match(explore, /^description: recon$/m);
		assert.equal(explore.endsWith("---\n\nBody.\n"), true, "prompt body must survive the rewrite");
		// mf-plan is no longer a settings slot, so saving must not rewrite it.
		assert.equal(readFileSync(path.join(agentsDir, "mf-plan.md"), "utf8"), "---\nname: mf-plan\ndescription: planner\ntools: read\nmodel: claude-opus-4-6\n---\n\nBody.\n");
	}

	// The final options row is reachable and describes itself.
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		down(h, 7);
		assert.match(h.row("minimal fan-out header"), /\boff\b/);
		assert.match(h.flat(), /Hide the phase band; the active phase's heading is drawn as its chip instead\. Applies to the next run\./);
		h.send(KEYS.escape);
		assert.equal(await pending, false);
	}

	// The draft toggle survives the roster-manager round trip without an early save.
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		down(h, 7);
		h.send(KEYS.space);
		up(h, 5);
		h.send(KEYS.enter); // agent rosters
		await h.mounted({ next: true });
		assert.equal(loadMoaConfig().minimalFanoutHeader, false, "the roster manager must not save the setup draft");
		h.send(KEYS.escape);
		await h.mounted({ next: true });
		h.send(KEYS.tab, KEYS.enter);
		assert.equal(await pending, true);
		assert.equal(loadMoaConfig().minimalFanoutHeader, true, "the toggle survives the roster round trip");
	}
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		down(h, 7);
		assert.match(h.row("minimal fan-out header"), /\bon\b/);
		h.send(KEYS.space, KEYS.escape);
		assert.equal(await pending, false);
		assert.equal(loadMoaConfig().minimalFanoutHeader, true, "Cancel discards the unsaved toggle change");
	}

	// Saving a roster persists it immediately even if the reopened settings dialog is cancelled.
	const immediateRoster = {
		name: "Immediate1",
		proposers: [
			{ ref: { provider: "anthropic", id: "claude-haiku-4-5" }, thinking: "medium" },
			{ ref: { provider: "anthropic", id: "claude-opus-4-6" }, thinking: "high" },
		],
		synthesizer: { ref: { provider: "anthropic", id: "claude-opus-4-6" }, thinking: "high" },
		implementer: { ref: { provider: "anthropic", id: "claude-haiku-4-5" }, thinking: "medium" },
		verifier: { ref: { provider: "anthropic", id: "claude-haiku-4-5" }, thinking: "off" },
	};
	saveMoaConfig({ ...loadMoaConfig(), rosters: [immediateRoster] });
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		assert.match(h.row("agent rosters"), /1 configured/);
		down(h, 2);
		h.send(KEYS.enter); // agent rosters
		await h.mounted({ next: true });
		assert.match(h.text(), /Immediate1/);
		h.send(KEYS.enter); // edit Immediate1 (same dialog)
		assert.match(h.text(), /AGENT ROSTER: IMMEDIATE1/);
		h.send(KEYS.enter); // Proposer 1's picker
		h.send(KEYS.tab, KEYS.down, KEYS.enter); // medium → high
		assert.match(h.row("Proposer 1"), /\(thinking: high\)/);
		h.send(KEYS.tab, KEYS.enter); // Save roster
		assert.equal(loadMoaConfig().rosters[0].proposers[0].thinking, "high", "a completed roster save is written at once");
		h.send(KEYS.escape); // Back from the list
		await h.mounted({ next: true });
		h.send(KEYS.escape); // Cancel the settings
		assert.equal(await pending, false);
		assert.equal(loadMoaConfig().rosters[0].proposers[0].thinking, "high", "cancelling the settings keeps the saved roster");
	}

	// The first-run title explains why the dialog appeared in place of the plan prompt.
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium", { firstRun: true });
		await h.mounted();
		assert.match(h.text(), /SET UP AGENTS AND ROSTERS BEFORE PLANNING/);
		h.send(KEYS.escape);
		assert.equal(await pending, false);
	}

	// At 80x24 the overview windows its rows and keeps its buttons; so does the slot picker.
	{
		const h = harness({ rows: 24, columns: 80 });
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		const overview = h.lines(80);
		assert.ok(overview.length <= 24, `the overview fits 24 rows, drew ${overview.length}`);
		assert.match(overview.join("\n"), /Save and Close\s+Cancel/);
		assert.match(overview.join("\n"), /↓ \d+ more/, "rows the window hides are counted");
		h.send(KEYS.enter);
		const slot = h.lines(80);
		assert.ok(slot.length <= 24, `the picker fits 24 rows, drew ${slot.length}`);
		assert.match(slot.join("\n"), /Select\s+Cancel/);
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, false);
	}

	// Cancel discards an unsaved max concurrent agents change.
	saveMoaConfig({ ...loadMoaConfig(), maxConcurrentAgents: 3 });
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		down(h, 5);
		h.send(KEYS.right, KEYS.escape);
		assert.equal(await pending, false);
		assert.equal(loadMoaConfig().maxConcurrentAgents, 3);
	}
	// Ctrl+C cancels the same way.
	{
		const h = harness();
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		down(h, 5);
		h.send(KEYS.right, KEYS.ctrlC);
		assert.equal(await pending, false, "ctrl+c cancels the settings");
		assert.equal(loadMoaConfig().maxConcurrentAgents, 3);
	}

	// The settings follow the user's pi keybindings: rebound cancel and move keys work, the
	// defaults they replaced do nothing, and the key row names the user's keys.
	{
		const h = dialogHarness({
			model: models[1],
			modelRegistry: registry,
			keybindings: { "tui.select.cancel": "ctrl+q", "tui.select.down": "ctrl+n" },
		});
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		const legend = h.row("↑/ctrl+n move");
		assert.match(legend, /ctrl\+q cancel/, "the key row names the rebound cancel key");
		assert.doesNotMatch(legend, /\besc\b/);
		h.send(KEYS.down);
		assert.match(h.row("explore agent"), /▸/, "Down is no longer a move key");
		h.send("\u000e"); // ctrl+n
		assert.match(h.row("cheap/fast agent"), /▸/, "ctrl+n moves down");
		h.send(KEYS.escape, KEYS.ctrlC);
		assert.match(h.text(), /MOA FUSION SETTINGS/, "Esc and Ctrl+C no longer cancel");
		h.send("\u0011"); // ctrl+q
		assert.equal(await pending, false, "ctrl+q cancels");
	}

	// Non-interactive callers must decline rather than block.
	assert.equal(await showMoaSetup({ ...harness().ctx, mode: "json" }, "medium"), false);
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA setup overlay tests passed.");
