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

// Flat overview row indices: explore agent, cheap/fast agent, agent rosters,
// the five option rows, then the decision classifier section.
const ROW = { DECISION_ENABLED: 8, DECISION_MODEL: 9, SIMPLE: 10, MEDIUM: 11 };

const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-setup-overlay-decision-test-"));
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

	const { classifierChoices, showMoaSetup } = await import("../src/ui/moaSetupOverlay.ts");
	const { loadMoaConfig, saveMoaConfig } = await import("../src/config/settings.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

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
	const harness = (registry) => dialogHarness({ model: opus, modelRegistry: registry });
	const moveTo = (h, row) => { for (let index = 0; index < row; index++) h.send(KEYS.down); };

	const slot = (ref, thinking) => ({ ref: { provider: ref.provider, id: ref.id }, thinking });
	const cheap = {
		name: "cheap",
		proposers: [slot(haiku, "medium"), slot(opus, "high")],
		synthesizer: slot(opus, "high"),
		implementer: slot(opus, "medium"),
		verifier: slot(haiku, "off"),
	};
	saveMoaConfig({ ...loadMoaConfig(), rosters: [cheap] });

	// The classifier row offers what pi has: every credentialed Jev model, and what auto resolves to.
	assert.deepEqual(classifierChoices({ modelRegistry: classifierRegistry }), {
		available: ["typesafe/jev-latest", "openrouter/typesafe/jev-1.13"],
		auto: "typesafe/jev-latest",
	});
	assert.deepEqual(classifierChoices({ modelRegistry: modelOnlyRegistry }), { available: [] });

	// Journey 1: enable the classifier, pin a model through the pick list, map SIMPLE to a roster, save.
	{
		const h = harness(classifierRegistry);
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		const overview = h.text();
		assert.match(overview, /DECISION CLASSIFIER/);
		assert.ok(overview.indexOf("OPTIONS") < overview.indexOf("DECISION CLASSIFIER"), "the classifier section follows options");
		assert.match(h.row("decision classifier "), /\boff\b/);
		assert.match(h.row("classifier model"), /auto \(typesafe\/jev-latest\)/, "auto names the model it resolves to");
		for (const tier of ["simple", "medium", "complex", "reasoning"]) assert.match(h.row(`${tier} roster`), /‹ \(none\) ›/);

		moveTo(h, ROW.DECISION_ENABLED);
		assert.match(h.text(), /pre-fill the pre-flight/, "the focused row describes the classifier");
		h.send(KEYS.space);
		assert.match(h.row("decision classifier "), /\bon\b/);
		h.send(KEYS.down); // classifier model
		assert.match(h.text(), /auto uses the first Jev model with credentials/);
		h.send(KEYS.enter);
		const picker = h.text();
		assert.match(picker, /DECISION CLASSIFIER — PICK THE JEV MODEL/);
		assert.match(picker, /auto/);
		assert.match(picker, /resolves to typesafe\/jev-latest/);
		assert.match(picker, /typesafe\/jev-latest/);
		assert.match(picker, /openrouter\/typesafe\/jev-1\.13/);
		h.send(KEYS.down, KEYS.down, KEYS.enter); // pin the openrouter one
		assert.match(h.row("classifier model"), /openrouter\/typesafe\/jev-1\.13/, "the pin shows on the overview");
		assert.match(h.row("decision classifier "), /\bon\b/, "the toggle survives the pick list");
		h.send(KEYS.down); // simple roster
		h.send(KEYS.right);
		assert.match(h.row("simple roster"), /‹ cheap ›/);
		h.send(KEYS.tab, KEYS.enter); // Save and Close
		assert.equal(await pending, true);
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
	}

	// Journey 2: Esc in the pick list keeps the previous pin; Cancel discards the draft.
	{
		const h = harness(classifierRegistry);
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		moveTo(h, ROW.DECISION_ENABLED);
		h.send(KEYS.space); // ON → OFF, unsaved
		h.send(KEYS.down, KEYS.enter); // pick list
		h.send(KEYS.escape); // keep the pin
		assert.match(h.row("classifier model"), /openrouter\/typesafe\/jev-1\.13/);
		assert.match(h.row("decision classifier "), /\boff\b/, "the unsaved toggle is still part of the draft");
		h.send(KEYS.escape); // Cancel
		assert.equal(await pending, false);
		assert.equal(loadMoaConfig().decision.enabled, true, "Cancel must not persist the toggle");
		assert.equal(loadMoaConfig().decision.provider, "openrouter");
	}

	// Journey 3: a pin that is no longer available is labelled, and a tier mapped to a roster
	// that no longer exists shows (none) and is dropped on save.
	{
		saveMoaConfig({
			...loadMoaConfig(),
			decision: { ...loadMoaConfig().decision, provider: "gone", model: "jev", tierRosters: { SIMPLE: "ghost", MEDIUM: "CHEAP" } },
		});
		const h = harness(classifierRegistry);
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		assert.match(h.row("classifier model"), /gone\/jev \(unavailable\)/);
		assert.match(h.row("simple roster"), /‹ \(none\) ›/, "a vanished roster reads as unmapped");
		assert.match(h.row("medium roster"), /‹ cheap ›/, "mapping names match case-insensitively");
		h.send(KEYS.tab, KEYS.enter); // Save and Close
		assert.equal(await pending, true);
		assert.deepEqual(loadMoaConfig().decision.tierRosters, { MEDIUM: "CHEAP" });
		assert.equal(loadMoaConfig().decision.provider, "gone", "an unavailable pin is kept until the user changes it");
	}

	// Journey 4: a registry without classifier support (or without credentials) explains itself and never throws.
	{
		saveMoaConfig({ ...loadMoaConfig(), decision: { ...loadMoaConfig().decision, provider: "auto", model: "auto" } });
		const h = harness(modelOnlyRegistry);
		const pending = showMoaSetup(h.ctx, "medium");
		await h.mounted();
		assert.match(h.row("classifier model"), /auto \(no Jev model has credentials\)/);
		// The pick list still opens with only `auto` on offer.
		moveTo(h, ROW.DECISION_MODEL);
		h.send(KEYS.enter);
		assert.match(h.text(), /no Jev model has credentials/);
		assert.doesNotMatch(h.text(), /jev-latest/);
		h.send(KEYS.escape, KEYS.escape);
		assert.equal(await pending, false);
	}
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("MoA setup overlay decision tests passed.");
