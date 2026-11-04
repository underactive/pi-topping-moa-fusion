import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const { decideSettleVerification } = await import("../src/planning/verificationDispatch.ts");
const { createPlanModeController } = await import("../src/planning/planMode.ts");
const base = {
	implementationTurns: 1,
	stopReason: "stop",
	hasHandoff: true,
	hasVerifier: true,
	outstandingDelegatedRuns: 0,
	pendingMessages: 0,
};

for (const [name, input, expected] of [
	["verify", {}, { action: "verify" }],
	["no implementation", { implementationTurns: 0 }, { action: "skip", reason: "not-implementation" }],
	["aborted flag", { aborted: true }, { action: "skip", reason: "cancelled" }],
	["aborted outcome", { outcome: "aborted" }, { action: "skip", reason: "cancelled" }],
	["aborted stop", { stopReason: "aborted" }, { action: "skip", reason: "cancelled" }],
	["error stop", { stopReason: "error" }, { action: "skip", reason: "turn-failed" }],
	["error outcome", { outcome: "error" }, { action: "skip", reason: "turn-failed" }],
	["tool stop", { stopReason: "toolUse" }, { action: "skip", reason: "tool-stop" }],
	["no handoff", { hasHandoff: false }, { action: "skip", reason: "no-handoff" }],
	["no verifier", { hasVerifier: false }, { action: "skip", reason: "no-verifier" }],
	["delegated work", { outstandingDelegatedRuns: 2 }, { action: "defer", reason: "delegated-work", outstanding: 2 }],
	["queued messages", { pendingMessages: 1 }, { action: "defer", reason: "queued-messages" }],
]) {
	assert.deepEqual(decideSettleVerification({ ...base, ...input }), expected, name);
}

// Historical checks win before the two new deferrals.
assert.deepEqual(decideSettleVerification({ ...base, stopReason: "toolUse", outstandingDelegatedRuns: 1 }), {
	action: "skip", reason: "tool-stop",
});
assert.deepEqual(decideSettleVerification({ ...base, outstandingDelegatedRuns: 1, pendingMessages: 1 }), {
	action: "defer", reason: "delegated-work", outstanding: 1,
});
// `/mf-plan-verify` shares this controller entrypoint: it refuses an active MoA
// run, overrides settled delegated deferral, then avoids a duplicate wake dispatch.
{
	const agentDir = mkdtempSync(path.join(tmpdir(), "moa-verify-now-guard-agent-"));
	const workRoot = mkdtempSync(path.join(tmpdir(), "moa-verify-now-guard-cwd-"));
	mkdirSync(path.join(agentDir, "mf-plan"), { recursive: true });
	writeFileSync(path.join(agentDir, "mf-plan", "settings.json"), "{}", "utf8");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const notices = [];
		const dispatches = [];
		const pi = {
			getThinkingLevel: () => "medium",
			getAllTools: () => [{ name: "read" }, { name: "write" }],
			getActiveTools: () => ["read", "write"],
			setActiveTools: () => {},
			appendEntry: () => {},
			getFlag: () => false,
			on: () => () => {},
		};
		const controller = createPlanModeController(pi, {
			runVerification: async (_ctx, _host, handoff) => { dispatches.push(handoff); },
		});
		const ctx = {
			cwd: workRoot,
			hasUI: false,
			mode: "print",
			isIdle: () => true,
			ui: {
				notify: (message) => notices.push(String(message)),
				setStatus: () => {},
				theme: { fg: (_color, text) => text },
			},
			sessionManager: { getEntries: () => [], getBranch: () => [] },
		};
		controller.setImplementationHandoff({
			plan: "# Approved plan\n\n1. Implement the feature.",
			planFilePath: path.join(workRoot, "plan.md"),
			verifier: { provider: "test", id: "verifier" },
			timestamp: 1,
		});

		controller.setActiveCancelSession({ title: "active MoA run", run: {} });
		await controller.verifyNow(ctx);
		assert.equal(dispatches.length, 0, "an active cancel session blocks verification");
		controller.setActiveCancelSession(undefined);

		controller.markImplementationPending(ctx);
		controller.onToolExecutionEnd({
			toolName: "subagent", isError: false,
			result: { details: { mode: "single", results: [], asyncId: "delegated-1" } },
		});
		controller.onMessageEnd({ message: { role: "assistant", stopReason: "stop", content: "Implemented." } }, ctx);
		controller.onAgentSettled({ type: "agent_settled", aborted: false }, ctx);
		assert.ok(notices.some((message) => /once 1 delegated subagent run/.test(message)), "settle defers verification while the delegated run is active");

		await controller.verifyNow(ctx);
		assert.equal(dispatches.length, 1, "verify-now overrides a settled delegated-work deferral");
		assert.equal(controller.isImplementationPending(), false, "the override settles the deferred implementation state");
		assert.equal(notices.some((message) => /Delegated work is still in progress/.test(message)), false);

		controller.onMessageEnd({ message: {
			role: "custom", customType: "subagent-notify", details: { runs: [{ runId: "delegated-1" }] },
		} }, ctx);
		// The manual override has already consumed the deferred state, so the
		// completion-triggered follow-up cannot dispatch a second verification.
		controller.onAgentSettled({ type: "agent_settled", aborted: false }, ctx);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(dispatches.length, 1, "a later completion notice does not dispatch verification twice");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(workRoot, { recursive: true, force: true });
	}
}

async function settleNoticeScenario({ stopReason = "stop", boundaryOutcome, pendingMessages = [], aborted = false } = {}) {
	const notices = [];
	const dispatches = [];
	const pi = {
		getThinkingLevel: () => "medium",
		getAllTools: () => [{ name: "read" }, { name: "write" }],
		getActiveTools: () => ["read", "write"],
		setActiveTools: () => {},
		appendEntry: () => {},
		getFlag: () => false,
		on: () => () => {},
	};
	const controller = createPlanModeController(pi, {
		runVerification: async () => { dispatches.push("verify"); },
	});
	const ctx = {
		cwd: process.cwd(),
		hasUI: false,
		mode: "print",
		isIdle: () => true,
		ui: {
			notify: (message) => notices.push(String(message)),
			setStatus: () => {},
			theme: { fg: (_color, text) => text },
		},
		sessionManager: { getEntries: () => [], getBranch: () => [] },
	};
	controller.setImplementationHandoff({
		plan: "# Approved plan\n\n1. Implement the feature.",
		planFilePath: path.join(process.cwd(), "plan.md"),
		verifier: { provider: "test", id: "verifier" },
		timestamp: 1,
	});
	controller.markImplementationPending(ctx);
	controller.onMessageEnd({ message: { role: "assistant", stopReason, content: "Implemented." } }, ctx);
	if (boundaryOutcome !== undefined) {
		controller.onAgentBeforeSettle({
			type: "agent_before_settle",
			entries: [],
			context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages, canContinue: false },
			outcome: boundaryOutcome,
		}, ctx);
	}
	controller.onAgentSettled({ type: "agent_settled", aborted }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	return { notices, dispatches };
}

// Expected verification skips and boundary deferrals are visible to the user;
// none of these lifecycle outcomes may quietly leave the implementation unverified.
{
	const toolStop = await settleNoticeScenario({ stopReason: "toolUse", boundaryOutcome: "completed" });
	assert.ok(toolStop.notices.some((message) => /Verification did not start — the implementation turn ended on a tool call/.test(message)));
	assert.equal(toolStop.dispatches.length, 0);

	const aborted = await settleNoticeScenario({ stopReason: "aborted", aborted: true });
	assert.ok(aborted.notices.some((message) => /Verification did not start — the implementation was cancelled/.test(message)));
	assert.equal(aborted.dispatches.length, 0);

	const boundaryVeto = await settleNoticeScenario({ stopReason: "stop", boundaryOutcome: "aborted" });
	assert.ok(boundaryVeto.notices.some((message) => /Verification did not start — the implementation was cancelled/.test(message)), "a vetoed settle boundary reports the cancellation");
	assert.equal(boundaryVeto.dispatches.length, 0);

	const blocked = await settleNoticeScenario({
		stopReason: "stop", boundaryOutcome: "completed", pendingMessages: [{ role: "user", content: "queued" }],
	});
	assert.ok(blocked.notices.some((message) => /Verification will start once queued messages are handled/.test(message)), "queued-message deferral is visible");
	assert.equal(blocked.dispatches.length, 0);
}

console.log("Verification dispatch, verify-now guards, and visible settle outcomes passed.");
