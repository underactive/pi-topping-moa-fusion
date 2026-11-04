import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const { buildVerifierChain, isKnownUnavailable } = await import("../src/moa/verifierCandidates.ts");
const ref = (id) => ({ provider: "test", id });
const handoff = {
	plan: "# Plan", planFilePath: "/tmp/plan.md", model: ref("implementer"), thinking: "high",
	verifier: ref("verifier"), verifierThinking: "low", timestamp: 1,
};
const config = {
	verifier: ref("configured"), synthesizer: ref("synth"),
	thinkingOverrides: { "test/configured": "medium", "test/synth": "xhigh" },
};
const chain = buildVerifierChain({ handoff, config, sessionModel: ref("session") });
assert.deepEqual(chain.map(({ ref: model, source, thinking, selfCheck }) => [model.id, source, thinking, selfCheck]), [
	["verifier", "handoff-verifier", "low", false],
	["configured", "configured-verifier", "medium", false],
	["synth", "synthesizer", "xhigh", false],
	["implementer", "implementer", "high", true],
	["session", "session", "low", true],
]);
const deduplicated = buildVerifierChain({
	handoff: { ...handoff, verifier: ref("synth") },
	config: { ...config, verifier: ref("synth") },
	sessionModel: ref("implementer"),
});
assert.deepEqual(deduplicated.map((candidate) => candidate.ref.id), ["synth", "implementer"]);
assert.equal(deduplicated.at(-1).selfCheck, true);

const knownModel = { provider: "test", id: "unavailable" };
const ctx = { modelRegistry: { find: () => knownModel, hasConfiguredAuth: () => false } };
assert.equal(isKnownUnavailable(ctx, ref("unavailable")), true);
assert.equal(isKnownUnavailable({ modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false } }, ref("unknown")), false);
assert.equal(isKnownUnavailable({ modelRegistry: { find: () => knownModel, hasConfiguredAuth: () => { throw new Error("stale"); } } }, ref("unavailable")), false);
console.log("Verifier candidate chain tests passed.");
