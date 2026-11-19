import assert from "node:assert/strict";

// Pre-flight roster sizing: the tier verdict becomes a roster suggestion only
// when the feature is on and the tier is mapped, and the wait never mounts an
// overlay for a classifier that answers promptly.
const { suggestPreflightRoster, suggestionNote, rosterSizingOverlay } = await import("../src/decision/preflight.ts");
const { DecisionGate } = await import("../src/decision/classify.ts");
const { defaultDecisionConfig } = await import("../src/config/settings.ts");

const jev = {
	type: "classifier",
	id: "jev-latest",
	name: "Jev",
	api: "typesafe-system-one",
	provider: "typesafe",
	baseUrl: "https://api.typesafe.ai/v1/",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64_000,
};

function tierResult(choice, overrides = {}) {
	return {
		api: "typesafe-system-one",
		provider: "typesafe",
		model: "jev-1.13.0",
		answers: { tier: { type: "choice", choice, confidence: 0.91, probabilities: { SIMPLE: 0.91, MEDIUM: 0.05, COMPLEX: 0.02, REASONING: 0.02 } } },
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function fakeRegistry(classify) {
	const calls = [];
	return {
		calls,
		findOfType: (_type, provider, id) => (provider === jev.provider && id === jev.id ? jev : undefined),
		getModelsOfType: () => [jev],
		getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
		async classify(model, context, options) {
			calls.push({ model, context, options });
			return classify(model, context, options);
		},
	};
}

const ref = (id) => ({ provider: "test", id });
const slot = (id, thinking = "medium") => ({ ref: ref(id), thinking });
const cheap = { name: "cheap", proposers: [slot("p1"), slot("p2")], synthesizer: slot("s"), implementer: slot("i"), verifier: slot("v") };
const config = (decision) => ({
	decision: { ...defaultDecisionConfig(), enabled: true, tierRosters: { SIMPLE: "cheap" }, ...decision },
	rosters: [cheap],
});
// Outside the TUI there is no overlay surface, so the wait is a plain await.
const ctx = (registry) => ({
	mode: "json",
	ui: { notify() {}, custom() { throw new Error("no overlay expected"); } },
	modelRegistry: registry,
});

// Off: nothing is classified and the pre-flight opens unchanged.
{
	const registry = fakeRegistry(async () => tierResult("SIMPLE"));
	assert.equal(await suggestPreflightRoster(ctx(registry), "fix typo", config({ enabled: false }), new DecisionGate()), undefined);
	assert.equal(registry.calls.length, 0);
}

// A mapped tier suggests its roster.
{
	const registry = fakeRegistry(async () => tierResult("SIMPLE"));
	const suggestion = await suggestPreflightRoster(ctx(registry), "fix typo", config(), new DecisionGate());
	assert.deepEqual(suggestion, { tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap });
	assert.equal(registry.calls[0].context.state.plan_request, "fix typo");
}

// An unmapped tier still reports the verdict, with no roster to apply.
{
	const registry = fakeRegistry(async () => tierResult("COMPLEX"));
	const suggestion = await suggestPreflightRoster(ctx(registry), "rework auth", config(), new DecisionGate());
	assert.deepEqual(suggestion, { tier: "COMPLEX", confidence: 0.91, model: "typesafe/jev-latest", roster: undefined });
}

// A mapping to a roster that no longer exists is the same as unmapped.
{
	const registry = fakeRegistry(async () => tierResult("SIMPLE"));
	const suggestion = await suggestPreflightRoster(ctx(registry), "fix typo", { ...config(), rosters: [] }, new DecisionGate());
	assert.equal(suggestion?.roster, undefined);
}

// A timeout is no suggestion.
{
	const registry = fakeRegistry(async () => tierResult("SIMPLE", { stopReason: "error", errorMessage: "Request timed out" }));
	assert.equal(await suggestPreflightRoster(ctx(registry), "fix typo", config(), new DecisionGate()), undefined);
}

// In the TUI a classifier that answers within the overlay's grace period never mounts the working overlay.
{
	const registry = fakeRegistry(async () => tierResult("SIMPLE"));
	const tuiCtx = { ...ctx(registry), mode: "tui" };
	const suggestion = await suggestPreflightRoster(tuiCtx, "fix typo", config(), new DecisionGate());
	assert.equal(suggestion?.roster?.name, "cheap");
}

// The overlay copy: skippable, and skipping yields no verdict.
{
	const overlay = rosterSizingOverlay();
	assert.equal(overlay.title, "Sizing the roster");
	assert.equal(overlay.skipLabel, "Skip sizing");
	assert.match(overlay.note, /opens the pre-flight unchanged/);
	assert.equal(overlay.skip(), undefined);
}

// The note the pre-flight shows.
assert.equal(
	suggestionNote({ tier: "SIMPLE", confidence: 0.91, model: "typesafe/jev-latest", roster: cheap }),
	"Pre-filled roster cheap: classifier rated this request SIMPLE (91%)",
);
assert.equal(
	suggestionNote({ tier: "SIMPLE", confidence: 0.905, model: "typesafe/jev-latest", roster: cheap }, ["Proposer 2"]),
	"Pre-filled roster cheap: classifier rated this request SIMPLE (91%) · skipped Proposer 2 — model not available",
);
assert.equal(
	suggestionNote({ tier: "COMPLEX", confidence: 0.8, model: "typesafe/jev-latest" }),
	"classifier rated this request COMPLEX (80%) · no roster is mapped to COMPLEX in /mf-plan-settings",
);

console.log("Decision preflight tests passed.");
