import assert from "node:assert/strict";

// The decision block's sanitize, the classifier picker value helpers, and the
// tier → roster resolution are pure; nothing here touches the settings file.
const {
	decisionClassifierSelection,
	decisionClassifierValue,
	defaultDecisionConfig,
	parseTierRosters,
	sanitizeDecisionConfig,
} = await import("../src/config/settings.ts");
const { resolveTierRoster } = await import("../src/config/rosters.ts");
const { TIERS, isTier, planTierContext, MAX_PLAN_REQUEST_CHARS, TIER_CRITERIA } = await import("../src/decision/tiers.ts");

// ── Tiers ────────────────────────────────────────────────────────────────
assert.deepEqual([...TIERS], ["SIMPLE", "MEDIUM", "COMPLEX", "REASONING"]);
assert.equal(isTier("SIMPLE"), true);
assert.equal(isTier("simple"), false, "tiers are case-sensitive, as the classifier returns them");
assert.equal(isTier(undefined), false);

// The tier question carries every tier as a criterion, and the request is clipped, never summarized.
{
	const context = planTierContext("add dark mode");
	assert.equal(context.state.plan_request, "add dark mode");
	assert.equal(context.questions.tier.type, "choice");
	assert.deepEqual(Object.keys(context.questions.tier.criteria), [...TIERS]);
	assert.equal(context.questions.tier.criteria.MEDIUM, TIER_CRITERIA.MEDIUM);
	const long = "x".repeat(MAX_PLAN_REQUEST_CHARS + 50);
	assert.equal(planTierContext(long).state.plan_request.length, MAX_PLAN_REQUEST_CHARS);
}

// ── Defaults ─────────────────────────────────────────────────────────────
assert.deepEqual(defaultDecisionConfig(), {
	enabled: false,
	provider: "auto",
	model: "auto",
	timeoutMs: 3000,
	circuitBreakerEnabled: true,
	circuitBreakerCooldownSeconds: 30,
	tierRosters: {},
});
assert.deepEqual(sanitizeDecisionConfig(undefined), defaultDecisionConfig());
assert.deepEqual(sanitizeDecisionConfig("jev"), defaultDecisionConfig());
assert.deepEqual(sanitizeDecisionConfig([]), defaultDecisionConfig());

// ── A complete block round-trips, with the timeout rounded ──────────────
{
	const full = {
		enabled: true,
		provider: "openrouter",
		model: "typesafe/jev-1.13",
		timeoutMs: 1500.4,
		circuitBreakerEnabled: false,
		circuitBreakerCooldownSeconds: 10,
		tierRosters: { SIMPLE: "cheap", REASONING: "Full" },
	};
	assert.deepEqual(sanitizeDecisionConfig(full), { ...full, timeoutMs: 1500 });
}

// ── Half pins read as auto; whitespace is trimmed ────────────────────────
for (const [provider, model] of [["auto", "x"], ["x", "auto"], ["", "x"], ["x", ""], [undefined, "x"], ["x", 3]]) {
	const sanitized = sanitizeDecisionConfig({ provider, model });
	assert.equal(sanitized.provider, "auto", `provider ${JSON.stringify(provider)} / model ${JSON.stringify(model)}`);
	assert.equal(sanitized.model, "auto");
}
assert.deepEqual(
	sanitizeDecisionConfig({ provider: " typesafe ", model: " jev-latest " }),
	{ ...defaultDecisionConfig(), provider: "typesafe", model: "jev-latest" },
);

// ── Bounds ───────────────────────────────────────────────────────────────
assert.equal(sanitizeDecisionConfig({ timeoutMs: -5 }).timeoutMs, 1);
assert.equal(sanitizeDecisionConfig({ timeoutMs: "3s" }).timeoutMs, 3000);
assert.equal(sanitizeDecisionConfig({ timeoutMs: 2499.6 }).timeoutMs, 2500);
assert.equal(sanitizeDecisionConfig({ circuitBreakerCooldownSeconds: -1 }).circuitBreakerCooldownSeconds, 0);
assert.equal(sanitizeDecisionConfig({ circuitBreakerCooldownSeconds: Number.NaN }).circuitBreakerCooldownSeconds, 30);
assert.equal(sanitizeDecisionConfig({ circuitBreakerEnabled: "no" }).circuitBreakerEnabled, true);
assert.equal(sanitizeDecisionConfig({ circuitBreakerEnabled: false }).circuitBreakerEnabled, false);
assert.equal(sanitizeDecisionConfig({ enabled: "yes" }).enabled, false);
assert.equal(sanitizeDecisionConfig({ enabled: true }).enabled, true);

// ── tierRosters keeps only known tiers with valid roster names ───────────
assert.deepEqual(parseTierRosters(undefined), {});
assert.deepEqual(parseTierRosters("cheap"), {});
assert.deepEqual(
	parseTierRosters({ SIMPLE: "bad name", MEDIUM: " ok1 ", COMPLEX: "a".repeat(25), REASONING: 7, EXTREME: "x", simple: "lower" }),
	{ MEDIUM: "ok1" },
);
assert.deepEqual(parseTierRosters({ SIMPLE: "cheap", REASONING: "Full" }), { SIMPLE: "cheap", REASONING: "Full" });

// ── Picker value ↔ provider/model ────────────────────────────────────────
assert.equal(decisionClassifierValue({ provider: "auto", model: "auto" }), "auto");
assert.equal(decisionClassifierValue({ provider: "auto", model: "x" }), "auto");
assert.equal(decisionClassifierValue({ provider: "openrouter", model: "typesafe/jev-1.13" }), "openrouter/typesafe/jev-1.13");
assert.deepEqual(decisionClassifierSelection("auto"), { provider: "auto", model: "auto" });
// Only the first slash separates provider from model: model ids may contain one.
assert.deepEqual(decisionClassifierSelection("openrouter/typesafe/jev-1.13"), { provider: "openrouter", model: "typesafe/jev-1.13" });
assert.deepEqual(decisionClassifierSelection("typesafe/jev-latest"), { provider: "typesafe", model: "jev-latest" });
for (const value of ["nonsense", "/x", "x/", ""]) {
	assert.deepEqual(decisionClassifierSelection(value), { provider: "auto", model: "auto" }, `value ${JSON.stringify(value)}`);
}

// ── Tier → roster resolution ─────────────────────────────────────────────
{
	const ref = (id) => ({ provider: "test", id });
	const slot = (id, thinking = "medium") => ({ ref: ref(id), thinking });
	const roster = (name) => ({ name, proposers: [slot("p1"), slot("p2")], synthesizer: slot("s"), implementer: slot("i"), verifier: slot("v") });
	const rosters = [roster("cheap"), roster("Full")];
	assert.equal(resolveTierRoster("SIMPLE", { SIMPLE: "CHEAP" }, rosters)?.name, "cheap", "roster names match case-insensitively");
	assert.equal(resolveTierRoster("REASONING", { REASONING: " full " }, rosters)?.name, "Full");
	assert.equal(resolveTierRoster("MEDIUM", { SIMPLE: "cheap" }, rosters), undefined, "an unmapped tier has no roster");
	assert.equal(resolveTierRoster("REASONING", { REASONING: "gone" }, rosters), undefined, "a deleted roster leaves the tier unmapped");
	assert.equal(resolveTierRoster("SIMPLE", {}, []), undefined);
}

console.log("Decision settings tests passed.");
