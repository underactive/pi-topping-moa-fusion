import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// MoaSetupComponent and the classifier picker use TypeScript parameter
// properties — run under the TS transform.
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
const TAB = "\t";
const ESCAPE = "\u001b";
const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const SPACE = " ";

// Flat overview row indices: explore agent, cheap/fast agent, agent rosters,
// the five option rows, then the decision classifier section.
const ROW = { DECISION_ENABLED: 8, DECISION_MODEL: 9, SIMPLE: 10, MEDIUM: 11 };

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-setup-overlay-decision-test-"));
const agentDir = path.join(tempRoot, "agent");
const agentsDir = path.join(agentDir, "agents");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousStdoutRows = process.stdout.rows;

try {
	// Tall enough that the whole overview renders unwindowed, so the section
	// at the bottom can be asserted on without scrolling to it first.
	process.stdout.rows = 80;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		path.join(agentsDir, "moa-explore.md"),
		"---\nname: moa-explore\ndescription: recon\ntools: read\nmodel: claude-haiku-4-5\nthinking: off\n---\n\nBody.\n",
		"utf8",
	);

	const { showMoaSetup } = await import("../src/ui/moaSetupOverlay.ts");
	const { loadMoaConfig, saveMoaConfig } = await import("../src/config/settings.ts");
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	const { stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");

	initTheme(undefined, false);

	const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
	const tui = { requestRender() {}, terminal: { rows: 80, columns: 120 } };
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: true };
	const opus = { provider: "anthropic", id: "claude-opus-4-6", reasoning: true };
	const models = [haiku, opus];
	const jevBase = {
		type: "classifier",
		name: "Jev",
		baseUrl: "",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
	const classifierModels = [
		{ ...jevBase, provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" },
		{ ...jevBase, provider: "openrouter", id: "typesafe/jev-1.13", api: "openrouter-system-one" },
	];
	const modelOnlyRegistry = {
		getAll: () => models,
		getAvailable: () => models,
		find: () => undefined,
		getRegisteredProviderIds: () => [],
	};
	const classifierRegistry = {
		...modelOnlyRegistry,
		findOfType: (_type, provider, id) => classifierModels.find((model) => model.provider === provider && model.id === id),
		getModelsOfType: () => classifierModels,
		getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
		classify: async () => { throw new Error("settings never classify"); },
	};

	const WIDTH = 96;
	const render = (component) => component.render(WIDTH).map(stripTerminalSequences);
	const assertWithinWidth = (lines) => {
		for (const line of lines) assert.ok(visibleWidth(line) <= WIDTH, `rendered line exceeds ${WIDTH} columns`);
	};
	// Each ctx.ui.custom call runs the next drive in the queue. The keybindings
	// slot is left undefined so the classifier picker falls back to pi's own.
	const drive = (registry, drives) => ({
		hasUI: true,
		mode: "tui",
		model: opus,
		modelRegistry: registry,
		ui: {
			notify: () => {},
			custom: (factory) => {
				let settle;
				const closed = new Promise((resolve) => { settle = resolve; });
				const next = drives.shift();
				assert.ok(next, "unexpected extra overlay in the staged settings flow");
				const component = factory(tui, theme, undefined, (value) => settle(value));
				next(component, settle);
				return closed;
			},
		},
	});
	const moveTo = (component, row) => { for (let index = 0; index < row; index++) component.handleInput(DOWN); };

	const slot = (ref, thinking) => ({ ref: { provider: ref.provider, id: ref.id }, thinking });
	const cheap = {
		name: "cheap",
		proposers: [slot(haiku, "medium"), slot(opus, "high")],
		synthesizer: slot(opus, "high"),
		implementer: slot(opus, "medium"),
		verifier: slot(haiku, "off"),
	};
	saveMoaConfig({ ...loadMoaConfig(), rosters: [cheap] });

	// ---------------------------------------------------------------------
	// Journey 1: enable the classifier, pin a model through the shared picker,
	// map SIMPLE to a roster, save.
	// ---------------------------------------------------------------------
	const views = [];
	const ctx = drive(classifierRegistry, [
		// Overlay 1: the overview shows the section with auto resolved, toggle it, open the picker row.
		(component) => {
			const overview = render(component);
			assertWithinWidth(overview);
			views.push(overview.join("\n"));
			moveTo(component, ROW.DECISION_ENABLED);
			component.handleInput(SPACE);
			assert.match(render(component).join("\n"), /decision classifier.*ON/);
			component.handleInput(DOWN); // classifier model
			component.handleInput(ENTER);
		},
		// Overlay 2: the classifier picker — auto, both credentialed models; pick the openrouter one.
		(component) => {
			const picker = render(component);
			assertWithinWidth(picker);
			views.push(picker.join("\n"));
			component.handleInput(DOWN);
			component.handleInput(DOWN);
			component.handleInput(ENTER);
		},
		// Overlay 3: the overview reopens with the pin and the toggle intact; map SIMPLE → cheap and save.
		(component) => {
			const reopened = render(component);
			views.push(reopened.join("\n"));
			moveTo(component, ROW.SIMPLE);
			component.handleInput(RIGHT);
			assert.match(render(component).join("\n"), /simple roster.*‹cheap›/);
			component.handleInput(TAB);
			component.handleInput(ENTER); // Save and Close
		},
	]);
	assert.equal(await showMoaSetup(ctx, "medium"), true);

	const [overview, picker, reopened] = views;
	assert.match(overview, /─ decision classifier ─/);
	assert.ok(overview.indexOf("─ options ─") < overview.indexOf("─ decision classifier ─"), "the classifier section follows options");
	assert.match(overview, /decision classifier.*OFF/);
	assert.match(overview, /classifier model\s+auto \(typesafe\/jev-latest\)/, "auto names the model it resolves to");
	assert.match(overview, /auto uses the first Jev model with credentials/);
	for (const tier of ["simple", "medium", "complex", "reasoning"]) assert.match(overview, new RegExp(`${tier} roster.*‹\\(none\\)›\\s+cheap`));
	assert.match(overview, /pre-fill the pre-flight/);

	assert.match(picker, /Decision classifier — pick the Jev model/);
	assert.match(picker, /auto/);
	assert.match(picker, /first configured Jev model: typesafe\/jev-latest/);
	assert.match(picker, /typesafe\/jev-latest/);
	assert.match(picker, /openrouter\/typesafe\/jev-1\.13/);

	assert.match(reopened, /classifier model\s+openrouter\/typesafe\/jev-1\.13/, "the pin shows on the reopened overview");
	assert.match(reopened, /decision classifier.*ON/, "the toggle survives the picker round trip");

	assert.deepEqual(loadMoaConfig().decision, {
		enabled: true,
		provider: "openrouter",
		model: "typesafe/jev-1.13",
		timeoutMs: 3000,
		circuitBreakerEnabled: true,
		circuitBreakerCooldownSeconds: 30,
		tierRosters: { SIMPLE: "cheap" },
	});
	assert.deepEqual(loadMoaConfig().rosters.map((roster) => roster.name), ["cheap"]);

	// ---------------------------------------------------------------------
	// Journey 2: Esc in the picker keeps the previous pin; Cancel discards the draft.
	// ---------------------------------------------------------------------
	{
		const cancelCtx = drive(classifierRegistry, [
			(component) => {
				moveTo(component, ROW.DECISION_ENABLED);
				component.handleInput(SPACE); // ON → OFF, unsaved
				component.handleInput(DOWN);
				component.handleInput(ENTER); // picker
			},
			(component) => component.handleInput(ESCAPE), // keep the pin
			(component) => {
				const text = render(component).join("\n");
				assert.match(text, /classifier model\s+openrouter\/typesafe\/jev-1\.13/);
				assert.match(text, /decision classifier.*OFF/, "the unsaved toggle is still part of the draft");
				component.handleInput(ESCAPE); // Cancel
			},
		]);
		assert.equal(await showMoaSetup(cancelCtx, "medium"), false);
		assert.equal(loadMoaConfig().decision.enabled, true, "Cancel must not persist the toggle");
		assert.equal(loadMoaConfig().decision.provider, "openrouter");
	}

	// ---------------------------------------------------------------------
	// Journey 3: a pin that is no longer available is labelled, and a tier
	// mapped to a roster that no longer exists shows (none) and is dropped on save.
	// ---------------------------------------------------------------------
	{
		saveMoaConfig({
			...loadMoaConfig(),
			decision: { ...loadMoaConfig().decision, provider: "gone", model: "jev", tierRosters: { SIMPLE: "ghost", MEDIUM: "CHEAP" } },
		});
		const staleCtx = drive(classifierRegistry, [
			(component) => {
				const text = render(component).join("\n");
				assert.match(text, /classifier model\s+gone\/jev \(unavailable\)/);
				assert.match(text, /simple roster.*‹\(none\)›/, "a vanished roster reads as unmapped");
				assert.match(text, /medium roster.*‹cheap›/, "mapping names match case-insensitively");
				component.handleInput(TAB);
				component.handleInput(ENTER); // Save and Close
			},
		]);
		assert.equal(await showMoaSetup(staleCtx, "medium"), true);
		assert.deepEqual(loadMoaConfig().decision.tierRosters, { MEDIUM: "CHEAP" });
		assert.equal(loadMoaConfig().decision.provider, "gone", "an unavailable pin is kept until the user changes it");
	}

	// ---------------------------------------------------------------------
	// Journey 4: a registry without classifier support (or without credentials)
	// explains itself and never throws.
	// ---------------------------------------------------------------------
	{
		saveMoaConfig({ ...loadMoaConfig(), decision: { ...loadMoaConfig().decision, provider: "auto", model: "auto" } });
		let plainOverview = "";
		const plainCtx = drive(modelOnlyRegistry, [
			(component) => {
				plainOverview = render(component).join("\n");
				component.handleInput(ESCAPE);
			},
		]);
		assert.equal(await showMoaSetup(plainCtx, "medium"), false);
		assert.match(plainOverview, /classifier model\s+auto \(no Jev model has credentials\)/);

		// The picker row still opens with only `auto` on offer.
		const emptyPickerCtx = drive(modelOnlyRegistry, [
			(component) => {
				moveTo(component, ROW.DECISION_MODEL);
				component.handleInput(ENTER);
			},
			(component) => {
				const text = render(component).join("\n");
				assert.match(text, /no Jev model has credentials/);
				component.handleInput(ESCAPE);
			},
			(component) => component.handleInput(ESCAPE),
		]);
		assert.equal(await showMoaSetup(emptyPickerCtx, "medium"), false);
	}
} finally {
	process.stdout.rows = previousStdoutRows;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA setup overlay decision tests passed.");
