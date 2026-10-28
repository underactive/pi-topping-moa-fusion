import assert from "node:assert/strict";

// The decision gate against a fake registry: when it calls the classifier,
// what it sends, how it reads the answers back, and how the shared circuit
// breaker keeps a timed-out classifier off the hot path.
const {
	DecisionGate,
	classifyConflictMateriality,
	classifyPlanTier,
	decisionRegistry,
	resolveDecisionModel,
} = await import("../src/decision/classify.ts");
const { TIER_QUESTION } = await import("../src/decision/tiers.ts");
const {
	MATERIALITY_CRITERIA,
	autoReconciledAnswers,
	materialityContext,
	materialityQuestionKey,
	partitionConflicts,
	readMateriality,
} = await import("../src/decision/materiality.ts");
const { defaultDecisionConfig } = await import("../src/config/settings.ts");
const { CHAT_VALUE, chatOption } = await import("../src/moa/conflicts.ts");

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
const openrouterJev = { ...jev, provider: "openrouter", id: "typesafe/jev-1.13", api: "openrouter-system-one" };

function okResult(answers, overrides = {}) {
	return {
		api: "typesafe-system-one",
		provider: "typesafe",
		model: "jev-1.13.0",
		answers,
		usage: {
			input: 300, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 304,
			cost: { input: 0.00001, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00001 },
		},
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function tierAnswer(choice, confidence = 0.91) {
	return {
		[TIER_QUESTION]: {
			type: "choice",
			choice,
			confidence,
			probabilities: { SIMPLE: 0.02, MEDIUM: 0.05, COMPLEX: 0.91, REASONING: 0.02 },
		},
	};
}

/** A registry stub that resolves only the models it is given and records every classify call. */
function fakeRegistry({ configured = ["typesafe"], models = [jev], classify } = {}) {
	const calls = [];
	return {
		calls,
		findOfType: (_type, provider, id) => models.find((model) => model.provider === provider && model.id === id),
		getModelsOfType: () => models,
		getProviderAuthStatus: (provider) => ({ configured: configured.includes(provider), source: "environment" }),
		async classify(model, context, options) {
			calls.push({ model, context, options });
			return classify ? classify(model, context, options) : okResult(tierAnswer("MEDIUM"));
		},
	};
}

const enabled = (overrides = {}) => ({ ...defaultDecisionConfig(), enabled: true, ...overrides });

// ── Feature detection ────────────────────────────────────────────────────
assert.equal(decisionRegistry(undefined), undefined);
assert.equal(decisionRegistry({ getAll: () => [] }), undefined, "a model-only registry has no classifier surface");
assert.ok(decisionRegistry(fakeRegistry()));

// ── Model resolution ─────────────────────────────────────────────────────
assert.equal(resolveDecisionModel(fakeRegistry(), defaultDecisionConfig()), undefined, "disabled resolves nothing");
assert.equal(resolveDecisionModel({}, enabled()), undefined);
assert.equal(resolveDecisionModel(fakeRegistry({ configured: [] }), enabled()), undefined, "no credentials, no model");
assert.equal(resolveDecisionModel(fakeRegistry(), enabled())?.id, "jev-latest");
assert.equal(
	resolveDecisionModel(fakeRegistry({ configured: ["typesafe", "openrouter"], models: [jev, openrouterJev] }), enabled({ provider: "openrouter", model: "typesafe/jev-1.13" }))?.provider,
	"openrouter",
	"a credentialed pin wins over the auto chain",
);
assert.equal(
	resolveDecisionModel(fakeRegistry(), enabled({ provider: "openrouter", model: "typesafe/jev-1.13" }))?.provider,
	"typesafe",
	"an unavailable pin falls through to the first credentialed known model",
);

// ── Tier classification ──────────────────────────────────────────────────
{
	// Off: the registry is never consulted.
	const registry = fakeRegistry();
	assert.equal(await classifyPlanTier({ registry, config: defaultDecisionConfig() }, "add dark mode", new DecisionGate()), undefined);
	assert.equal(registry.calls.length, 0);

	// No classifier surface, no credentials: no call, no verdict.
	assert.equal(await classifyPlanTier({ registry: {}, config: enabled() }, "add dark mode", new DecisionGate()), undefined);
	const unconfigured = fakeRegistry({ configured: [] });
	assert.equal(await classifyPlanTier({ registry: unconfigured, config: enabled() }, "add dark mode", new DecisionGate()), undefined);
	assert.equal(unconfigured.calls.length, 0);

	// A verdict: the plan request rides as state, the tier question as the only question, retries pinned to zero.
	const verdict = await classifyPlanTier({ registry, config: enabled({ timeoutMs: 2500 }) }, "add dark mode", new DecisionGate());
	assert.deepEqual(verdict, {
		tier: "MEDIUM",
		confidence: 0.91,
		probabilities: { SIMPLE: 0.02, MEDIUM: 0.05, COMPLEX: 0.91, REASONING: 0.02 },
		model: "typesafe/jev-latest",
		latencyMs: verdict.latencyMs,
	});
	assert.equal(registry.calls.length, 1);
	const [call] = registry.calls;
	assert.equal(call.context.state.plan_request, "add dark mode");
	assert.deepEqual(Object.keys(call.context.questions), [TIER_QUESTION]);
	assert.equal(call.options.timeoutMs, 2500);
	assert.equal(call.options.maxRetries, 0);

	// An unknown tier or a malformed confidence is no verdict.
	const odd = fakeRegistry({ classify: async () => okResult(tierAnswer("EXTREME")) });
	assert.equal(await classifyPlanTier({ registry: odd, config: enabled() }, "x", new DecisionGate()), undefined);
	const overconfident = fakeRegistry({ classify: async () => okResult(tierAnswer("SIMPLE", 1.5)) });
	assert.equal(await classifyPlanTier({ registry: overconfident, config: enabled() }, "x", new DecisionGate()), undefined);
	const empty = fakeRegistry({ classify: async () => okResult({}) });
	assert.equal(await classifyPlanTier({ registry: empty, config: enabled() }, "x", new DecisionGate()), undefined);
}

// ── Circuit breaker ──────────────────────────────────────────────────────
{
	let clock = 0;
	let fail = true;
	const registry = fakeRegistry({
		classify: async () => fail
			? okResult({}, { stopReason: "error", errorMessage: "Request timed out after 3000 ms" })
			: okResult(tierAnswer("SIMPLE")),
	});
	const gate = new DecisionGate(() => clock);
	const deps = { registry, config: enabled({ circuitBreakerCooldownSeconds: 30 }), now: () => clock };

	assert.equal(gate.breakerState(), "closed");
	assert.equal(await classifyPlanTier(deps, "x", gate), undefined, "a timeout is no verdict");
	assert.equal(gate.breakerState(), "open");
	assert.equal(gate.opens, 1);

	// While open, the classifier is not even called.
	assert.equal(await classifyPlanTier(deps, "x", gate), undefined);
	assert.equal(registry.calls.length, 1, "an open circuit skips the call");

	// After the cooldown one probe is admitted; success closes the circuit.
	clock = 30_000;
	fail = false;
	assert.equal((await classifyPlanTier(deps, "x", gate))?.tier, "SIMPLE");
	assert.equal(registry.calls.length, 2);
	assert.equal(gate.breakerState(), "closed");

	// The breaker can be switched off: a timeout then no longer skips the next call.
	const direct = fakeRegistry({
		classify: async () => okResult({}, { stopReason: "error", errorMessage: "deadline exceeded" }),
	});
	const openGate = new DecisionGate(() => clock);
	const noBreaker = { registry: direct, config: enabled({ circuitBreakerEnabled: false }), now: () => clock };
	await classifyPlanTier(noBreaker, "x", openGate);
	await classifyPlanTier(noBreaker, "x", openGate);
	assert.equal(direct.calls.length, 2, "with the breaker off every call goes through");

	// Non-timeout failures never open the circuit: a thrown error, a provider error, an abort.
	for (const classify of [
		async () => { throw new Error("boom"); },
		async () => okResult({}, { stopReason: "error", errorMessage: "401 unauthorized" }),
		async () => okResult({}, { stopReason: "aborted" }),
	]) {
		const flaky = fakeRegistry({ classify });
		const flakyGate = new DecisionGate(() => clock);
		assert.equal(await classifyPlanTier({ registry: flaky, config: enabled(), now: () => clock }, "x", flakyGate), undefined);
		assert.equal(flakyGate.breakerState(), "closed");
		assert.equal(flakyGate.opens, 0);
	}
}

// ── Materiality ──────────────────────────────────────────────────────────
const storage = {
	id: "conflict-0-storage",
	label: "Storage",
	prompt: "Choose where sign-in information is stored.",
	options: [
		{ value: "keep-cookies-0", label: "Keep the current sign-in experience (Recommended)", description: "Secure, HttpOnly cookies; backed by 2 of 3 proposals (2 distinct models).", recommended: true },
		{ value: "proposer-2-jwt-1", label: "Make sign-in data available to browser code", description: "JWTs in localStorage.", proposerLabel: "Proposer 2", recommended: false },
		chatOption(),
	],
};
const naming = {
	id: "conflict-1-naming",
	label: "Naming",
	prompt: "Choose the helper's name.",
	options: [
		{ value: "camel-0", label: "Use camelCase names (Recommended)", description: "Matches the module; backed by 3 of 3 proposals (2 distinct models).", recommended: true },
		{ value: "proposer-3-snake-1", label: "Use snake_case names", description: "Matches the Python side.", proposerLabel: "Proposer 3", recommended: false },
		chatOption(),
	],
};
const noRecommendation = {
	id: "conflict-2-bare",
	label: "Bare",
	prompt: "No recommendation surfaced.",
	options: [
		{ value: "proposer-1-a-0", label: "Option A", description: "", proposerLabel: "Proposer 1", recommended: false },
		chatOption(),
	],
};

{
	const context = materialityContext([storage, naming], "add sign-in");
	assert.deepEqual(Object.keys(context.questions), [materialityQuestionKey(0), materialityQuestionKey(1)]);
	assert.equal(context.questions.conflict_0.type, "choice");
	assert.deepEqual(context.questions.conflict_0.criteria, MATERIALITY_CRITERIA);
	assert.match(context.questions.conflict_1.instructions, /conflict 1 \(`Naming`\)/);
	assert.equal(context.state.plan_request, "add sign-in");
	const [first] = context.state.conflicts;
	assert.equal(first.index, 0);
	assert.equal(first.label, "Storage");
	assert.equal(first.decision, storage.prompt);
	assert.equal(first.recommended.outcome, "Keep the current sign-in experience", "the overlay's (Recommended) tag is stripped");
	assert.equal(first.recommended.details, storage.options[0].description);
	assert.deepEqual(first.alternatives, [{ proposer: "Proposer 2", outcome: "Make sign-in data available to browser code", details: "JWTs in localStorage." }]);
	assert.ok(!JSON.stringify(context.state).includes(CHAT_VALUE), "the chat option is not a classifier alternative");
	assert.equal(materialityContext([noRecommendation]).state.conflicts[0].recommended, null);
	assert.equal(materialityContext([storage]).state.plan_request, undefined);
}

{
	const choice = (value, confidence = 0.8) => ({ type: "choice", choice: value, confidence, probabilities: { material: value === "material" ? confidence : 1 - confidence, detail: value === "detail" ? confidence : 1 - confidence } });
	const read = readMateriality({ conflict_0: choice("material"), conflict_1: choice("detail") }, [storage, naming]);
	assert.deepEqual([...read], [["conflict-0-storage", "material"], ["conflict-1-naming", "detail"]]);
	// Missing, wrong-typed, or unexpected answers read as material.
	const partial = readMateriality({ conflict_1: { type: "bool", probability: 0.9 } }, [storage, naming]);
	assert.deepEqual([...partial], [["conflict-0-storage", "material"], ["conflict-1-naming", "material"]]);
	assert.deepEqual([...readMateriality({ conflict_0: choice("trivial") }, [storage])], [["conflict-0-storage", "material"]]);

	// Partition: no verdict keeps everything interactive; a detail with no recommendation stays material.
	assert.deepEqual(partitionConflicts([storage, naming], undefined), { material: [storage, naming], detail: [] });
	const verdict = new Map([["conflict-0-storage", "material"], ["conflict-1-naming", "detail"], ["conflict-2-bare", "detail"]]);
	assert.deepEqual(partitionConflicts([storage, naming, noRecommendation], verdict), { material: [storage, noRecommendation], detail: [naming] });

	const auto = autoReconciledAnswers([naming, noRecommendation]);
	assert.deepEqual([...auto], [["conflict-1-naming", { optionValue: "camel-0", kind: "auto" }]]);
}

{
	// The gate call for materiality: one call for every conflict, answers mapped back by id.
	const registry = fakeRegistry({
		classify: async (_model, context) => okResult(Object.fromEntries(
			Object.keys(context.questions).map((key, index) => [key, {
				type: "choice",
				choice: index === 1 ? "detail" : "material",
				confidence: 0.75,
				probabilities: { material: index === 1 ? 0.25 : 0.75, detail: index === 1 ? 0.75 : 0.25 },
			}]),
		)),
	});
	const verdict = await classifyConflictMateriality({ registry, config: enabled() }, [storage, naming], "add sign-in", new DecisionGate());
	assert.deepEqual([...verdict], [["conflict-0-storage", "material"], ["conflict-1-naming", "detail"]]);
	assert.equal(registry.calls.length, 1);
	assert.equal(registry.calls[0].context.state.plan_request, "add sign-in");

	// No conflicts: nothing to ask, nothing called.
	assert.deepEqual([...(await classifyConflictMateriality({ registry, config: enabled() }, [], undefined, new DecisionGate()))], []);
	assert.equal(registry.calls.length, 1);

	// A failed call is no verdict at all, not "everything is material" — callers decide.
	const broken = fakeRegistry({ classify: async () => okResult({}, { stopReason: "error", errorMessage: "500" }) });
	assert.equal(await classifyConflictMateriality({ registry: broken, config: enabled() }, [storage], undefined, new DecisionGate()), undefined);
	// Disabled: no call.
	assert.equal(await classifyConflictMateriality({ registry, config: defaultDecisionConfig() }, [storage], undefined, new DecisionGate()), undefined);
	assert.equal(registry.calls.length, 1);
}

console.log("Decision classify tests passed.");
