import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { runImplementationVerification, isVerifierStartFailure, formatVerifierFailure } = await import("../src/moa/verification.ts");
const { routeSelectPrompts } = await import("./helpers/select-dialog.mjs");

assert.equal(isVerifierStartFailure({ cancelled: false, failed: true, exitCode: 1, messageCount: 0 }), true,
	"a nonzero exit with no messages qualifies for failover");
assert.equal(isVerifierStartFailure({ cancelled: false, failed: true, messageCount: 0 }), true,
	"a failed no-message result with no exit code still matches the zero-message predicate");
assert.equal(isVerifierStartFailure({ cancelled: false, failed: true, stopReason: "error", assistantStarted: true, messageCount: 1 }), true,
	"a provider error still qualifies after an assistant message starts");
assert.equal(isVerifierStartFailure({ cancelled: true, failed: false, stopReason: "error", assistantStarted: true, messageCount: 1 }), false,
	"cancellation never qualifies for failover");
assert.match(formatVerifierFailure({ stopReason: "error", assistantStarted: true, messageCount: 1, errorMessage: "provider reset" }), /provider error/,
	"diagnostics use the same provider-error classification as the failover predicate");

const COMPLETE = "## Verification Result\n**Verdict:** complete\n**Summary:** Every approved step landed.";
const PARTIAL = "## Verification Result\n**Verdict:** partial\n**Summary:** A step remains incomplete.\n\n### Gaps\n- Step 1 — missing evidence.";
const OK = () => ({
	cancelled: false,
	exitCode: 0,
	stopReason: "stop",
	errorMessage: undefined,
	stderr: "",
	messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
});
const failed = (message = "provider unavailable") => ({
	cancelled: false,
	exitCode: 1,
	stopReason: "error",
	errorMessage: message,
	stderr: "",
	messages: [],
});
const cancelled = () => ({
	cancelled: true,
	exitCode: 130,
	stopReason: "aborted",
	errorMessage: undefined,
	stderr: "",
	messages: [],
});
const verdict = (text) => ({
	cancelled: false,
	exitCode: 0,
	stopReason: "stop",
	errorMessage: undefined,
	stderr: "",
	messages: [{ role: "assistant", content: [{ type: "text", text }] }],
});

function makeEnvironment({ config = {}, hasUI = false, mode = "print", selection, sessionModel, knownUnavailable, repoPlanSlug, onActiveCancelSession } = {}) {
	const workRoot = mkdtempSync(path.join(tmpdir(), "moa-verifier-failover-cwd-"));
	const agentDir = mkdtempSync(path.join(tmpdir(), "moa-verifier-failover-agent-"));
	mkdirSync(path.join(agentDir, "mf-plan"), { recursive: true });
	writeFileSync(path.join(agentDir, "mf-plan", "settings.json"), JSON.stringify(config), "utf8");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const notifications = [];
	const outcomes = [];
	const selections = [];
	const handoffs = [];
	const statuses = [];
	const ctx = {
		cwd: workRoot,
		hasUI,
		mode,
		model: sessionModel,
		modelRegistry: {
			getRegisteredProviderIds: () => [],
			find: (provider, id) => knownUnavailable ? { provider, id } : undefined,
			hasConfiguredAuth: (model) => model.id !== knownUnavailable,
		},
		ui: {
			notify: (message) => notifications.push(String(message)),
			select: async (title, options) => {
				selections.push({ title, options });
				if (typeof selection === "function") return selection(title, options, selections.length);
				return selection;
			},
			theme: {
				fg: (_color, text) => text,
				bg: (_color, text) => text,
			},
		},
	};
	routeSelectPrompts(ctx.ui);
	const widget = {
		setActivePhase: () => {},
		switchToVerifying: (_ref, status) => statuses.push(status),
		getRoleStatus: () => ({}),
		updateRoleTranscript: () => {},
		updateRoleUsage: () => {},
		updateRoleActivity: () => {},
		updateRoleOutput: () => {},
		settleRoleRow: () => {},
		phaseModels: () => ({ Verify: { provider: "test", id: "initial" } }),
		setPhaseModels: () => {},
	};
	const host = {
		getActiveProgressWidget: () => widget,
		getPlanRepoSlug: () => repoPlanSlug,
		setImplementationHandoff: (handoff) => handoffs.push(handoff),
		setActiveCancelSession: (session) => { onActiveCancelSession?.(session); },
		stopActiveProgressWidget: () => {},
		markImplementationPending: () => {},
		noteRunError: () => {},
		noteVerificationOutcome: (_ctx, outcome) => outcomes.push(outcome),
		currentThinkingLevel: () => "medium",
		applyImplementingSelection: async () => true,
		pi: { sendUserMessage: async () => {} },
	};

	return {
		ctx, host, notifications, outcomes, selections, handoffs, statuses, workRoot,
		cleanup() {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			rmSync(workRoot, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		},
	};
}

function makeHandoff({ verifier = { provider: "test", id: "first" }, verifierThinking = "low", model, plan = "# Plan\n\n1. Implement the feature.", repoPlanSlug } = {}) {
	return {
		plan,
		planFilePath: path.join(".pi", "mf-plan", `${repoPlanSlug ?? "feature"}__plan.md`),
		model,
		verifier,
		verifierThinking,
		verificationRepairs: 0,
		repoPlanSlug,
		timestamp: 1,
	};
}

function verifierModelFromArgs(args) {
	return args[7];
}

// A never-started verifier automatically fails over in a headless session, and
// both the model and thinking level used for its check and verdict stay aligned.
{
	const env = makeEnvironment({
		config: {
			synthesizer: { provider: "test", id: "backup" },
			thinkingOverrides: { "test/backup": "xhigh" },
		},
		repoPlanSlug: "auto-fallback",
	});
	try {
		const launches = [];
		let call = 0;
		const runSingleAgent = async (...args) => {
			launches.push({ model: verifierModelFromArgs(args), thinking: args[8], task: args[3] });
			call++;
			if (call === 1) return failed();
			if (call === 2) return OK();
			return verdict(COMPLETE);
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff({ verifier: { provider: "test", id: "first" } }), "Implemented.", { runSingleAgent });
		assert.deepEqual(launches.map((item) => [item.model, item.thinking]), [
			["test/first", "low"], ["test/backup", "xhigh"], ["test/backup", "xhigh"],
		]);
		assert.equal(env.selections.length, 0, "headless auto-failover never opens a selector");
		assert.ok(env.notifications.some((message) => /test\/first could not start .*test\/backup instead/.test(message)));
		assert.deepEqual(env.outcomes.map(({ status, verifierLabel, selfCheck }) => ({ status, verifierLabel, selfCheck })), [
			{ status: "passed", verifierLabel: "test/backup", selfCheck: false },
		]);
		const report = readFileSync(path.join(env.workRoot, ".pi", "mf-plan", "auto-fallback__verification.md"), "utf8");
		assert.match(report, /^> Verified by test\/backup after test\/first could not start\./, "automatic startup fallback is attributed in the saved report");
	} finally {
		env.cleanup();
	}
}

// A positively known missing credential skips that fallback candidate; the
// implementer is last resort and is explicitly marked as a self-check.
{
	const env = makeEnvironment({
		config: { synthesizer: { provider: "test", id: "no-auth" } },
		knownUnavailable: "no-auth",
	});
	try {
		const launches = [];
		let call = 0;
		const runSingleAgent = async (...args) => {
			launches.push(verifierModelFromArgs(args));
			call++;
			if (call === 1) return failed();
			if (call === 2) return OK();
			return verdict(COMPLETE);
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff({
			verifier: { provider: "test", id: "first" },
			model: { provider: "test", id: "implementer" },
		}), "Implemented.", { runSingleAgent });
		assert.deepEqual(launches, ["test/first", "test/implementer", "test/implementer"]);
		assert.ok(env.notifications.some((message) => /self-check: same model as the implementer/.test(message)));
		assert.deepEqual(env.outcomes.map(({ status, verifierLabel, selfCheck }) => ({ status, verifierLabel, selfCheck })), [
			{ status: "passed", verifierLabel: "test/implementer", selfCheck: true },
		]);
	} finally {
		env.cleanup();
	}
}

// A configured verifier is never skipped on credential metadata: it gets its
// own preflight so the user's configured choice produces the real failure.
{
	const env = makeEnvironment({
		config: { verifier: { provider: "test", id: "configured" } },
		knownUnavailable: "configured",
	});
	try {
		const launches = [];
		let call = 0;
		const runSingleAgent = async (...args) => {
			launches.push(verifierModelFromArgs(args));
			call++;
			if (call === 1) return failed();
			if (call === 2) return OK();
			return verdict(COMPLETE);
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff({ verifier: { provider: "test", id: "first" } }), "Implemented.", { runSingleAgent });
		assert.deepEqual(launches, ["test/first", "test/configured", "test/configured"]);
	} finally {
		env.cleanup();
	}
}

// Once all automatic candidates fail to start, TUI recovery exposes a picker;
// choosing a manual model resumes at its own preflight and verdict. Its report
// is attributed because the report-producing candidate is not the first one.
{
	const env = makeEnvironment({ hasUI: true, mode: "tui", selection: "Choose another verifier model", repoPlanSlug: "manual-switch" });
	try {
		const launches = [];
		let call = 0;
		let pickerCalls = 0;
		const runSingleAgent = async (...args) => {
			launches.push(verifierModelFromArgs(args));
			call++;
			if (call <= 2) return failed();
			if (call === 3) return OK();
			return verdict(COMPLETE);
		};
		const pickVerifier = async () => {
			pickerCalls++;
			return { ref: { provider: "manual", id: "chosen" }, thinking: "high" };
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff({
			verifier: { provider: "test", id: "first" },
			model: { provider: "test", id: "implementer" },
		}), "Implemented.", { runSingleAgent, pickVerifier });
		assert.deepEqual(launches, ["test/first", "test/implementer", "manual/chosen", "manual/chosen"]);
		assert.equal(env.selections.length, 1, "the recovery dialog opens only after the chain is exhausted");
		assert.equal(pickerCalls, 1);
		assert.equal(env.handoffs.at(-1).verifier.id, "chosen");
		assert.equal(env.outcomes.at(-1).status, "passed");
		assert.equal(env.outcomes.at(-1).verifierLabel, "manual/chosen");
		const report = readFileSync(path.join(env.workRoot, ".pi", "mf-plan", "manual-switch__verification.md"), "utf8");
		assert.match(report, /^> Verified by manual\/chosen after test\/first could not start\./,
			"a manually selected non-first verifier is identified in the saved report");
	} finally {
		env.cleanup();
	}
}

// Cancellation is not treated as a start failure or retried against another
// candidate in headless mode; every terminal path records its hidden outcome.
{
	const env = makeEnvironment({ config: { synthesizer: { provider: "test", id: "backup" } } });
	try {
		let calls = 0;
		const runSingleAgent = async () => { calls++; return cancelled(); };
		await runImplementationVerification(env.ctx, env.host, makeHandoff({
			verifier: { provider: "test", id: "first" },
			model: { provider: "test", id: "implementer" },
		}), "Implemented.", { runSingleAgent });
		assert.equal(calls, 1, "cancellation does not advance the candidate chain");
		assert.equal(env.outcomes.at(-1).status, "cancelled");
	} finally {
		env.cleanup();
	}
}

// A failed full run advances through the remaining candidates even when it is
// not a startup-shaped failure; recovery cannot open before chain exhaustion.
{
	const env = makeEnvironment({
		config: { synthesizer: { provider: "test", id: "backup" } },
		hasUI: true,
		mode: "tui",
		selection: "Skip verification",
	});
	try {
		const launches = [];
		let call = 0;
		const runSingleAgent = async (...args) => {
			launches.push(verifierModelFromArgs(args));
			call++;
			if (call === 1) return OK();
			if (call === 2) return {
				cancelled: false,
				exitCode: 1,
				stopReason: "stop",
				errorMessage: "child exited after a partial response",
				stderr: "",
				messages: [{ role: "assistant", content: [{ type: "text", text: "partial response" }] }],
			};
			if (call === 3) return OK();
			return verdict(COMPLETE);
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", { runSingleAgent });
		assert.deepEqual(launches, ["test/first", "test/first", "test/backup", "test/backup"]);
		assert.equal(env.selections.length, 0, "recovery stays closed while an automatic candidate remains");
		assert.ok(env.notifications.some((message) => /Verifier test\/first failed .*verifying with test\/backup instead/.test(message)));
		assert.equal(env.outcomes.at(-1).status, "passed");
	} finally {
		env.cleanup();
	}
}

// A provider error after an assistant message starts advances to the next
// candidate in both headless and TUI sessions, and the final report names it.
for (const { hasUI, mode } of [{ hasUI: false, mode: "print" }, { hasUI: true, mode: "tui" }]) {
	const slug = `post-start-${mode}`;
	const env = makeEnvironment({
		config: { synthesizer: { provider: "test", id: "automatic-backup" } },
		hasUI,
		mode,
		repoPlanSlug: slug,
	});
	try {
		const launches = [];
		let call = 0;
		const runSingleAgent = async (...args) => {
			launches.push(verifierModelFromArgs(args));
			call++;
			if (call === 1) return OK();
			if (call === 2) return {
				...failed("provider failed during the audit"),
				assistantStarted: true,
				messages: [{ role: "assistant", content: [{ type: "text", text: "provider error after start" }] }],
			};
			if (call === 3) return OK();
			return verdict(COMPLETE);
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", { runSingleAgent });
		assert.deepEqual(launches, ["test/first", "test/first", "test/automatic-backup", "test/automatic-backup"],
			`${mode}: a provider error after assistant start advances automatically`);
		assert.equal(env.selections.length, 0, `${mode}: failover happens before recovery UI`);
		assert.ok(env.notifications.some((message) => /test\/first could not start .*test\/automatic-backup instead/.test(message)));
		const report = readFileSync(path.join(env.workRoot, ".pi", "mf-plan", `${slug}__verification.md`), "utf8");
		assert.match(report, /^> Verified by test\/automatic-backup after test\/first could not start\./);
	} finally {
		env.cleanup();
	}
}

// Project-check cancellation records its own terminal outcome and never starts
// a verifier subprocess. The injected check waits on the signal so cancellation
// is deterministic and independent of OS process timing.
{
	let projectCheckSession;
	const env = makeEnvironment({
		onActiveCancelSession: (session) => {
			if (session?.title === "MoA verification — project checks") {
				projectCheckSession = session;
				queueMicrotask(() => session.run?.cancelAll());
			}
		},
	});
	try {
		writeFileSync(path.join(env.workRoot, "package.json"), JSON.stringify({ scripts: { check: "true" } }), "utf8");
		let verifierCalls = 0;
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", {
			runSingleAgent: async () => { verifierCalls++; return assert.fail("cancelled project checks must stop before verifier launch"); },
			runVerifyScript: async (_cwd, script, signal) => {
				assert.equal(script, "check");
				return await new Promise((resolve) => {
					if (signal.aborted) {
						resolve({ script, command: "npm run check", status: "fail", exitCode: 130, relevantOutput: "cancelled" });
						return;
					}
					signal.addEventListener("abort", () => resolve({
						script, command: "npm run check", status: "fail", exitCode: 130, relevantOutput: "cancelled",
					}), { once: true });
				});
			},
		});
		assert.equal(projectCheckSession.run.cancelAllRequested, true);
		assert.equal(verifierCalls, 0);
		assert.equal(env.outcomes.at(-1).status, "cancelled", "cancelled project checks report a cancelled terminal outcome");
	} finally {
		env.cleanup();
	}
}

// A successful preflight followed by an unparseable report is an inconclusive
// terminal result, distinct from a verifier process failure.
{
	const env = makeEnvironment();
	try {
		let calls = 0;
		const runSingleAgent = async () => {
			calls++;
			return calls === 1 ? OK() : verdict("No structured verdict was emitted.");
		};
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", { runSingleAgent });
		assert.equal(env.outcomes.at(-1).status, "inconclusive");
	} finally {
		env.cleanup();
	}
}

// Choosing to stop after an unparseable verifier response remains inconclusive,
// not skipped; the user did not waive the missing verdict.
{
	const env = makeEnvironment({ hasUI: true, mode: "tui", selection: "Skip verification" });
	try {
		let calls = 0;
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", {
			runSingleAgent: async () => ++calls === 1 ? OK() : verdict("No structured verdict was emitted."),
		});
		assert.equal(env.outcomes.at(-1).status, "inconclusive");
	} finally {
		env.cleanup();
	}
}

// Terminal statuses remain distinct for unrecoverable failure, skipped runs,
// explicit acceptance, and a completed but non-passing verification.
{
	const env = makeEnvironment();
	try {
		await runImplementationVerification(env.ctx, env.host, makeHandoff({ plan: "" }), "Implemented.", {
			runSingleAgent: async () => assert.fail("a missing approved plan must not launch a verifier"),
		});
		assert.equal(env.outcomes.at(-1).status, "failed", "missing plan content is a failed terminal outcome");
	} finally {
		env.cleanup();
	}
}
{
	const env = makeEnvironment();
	try {
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", {
			runSingleAgent: async () => failed(),
		});
		assert.equal(env.outcomes.at(-1).status, "failed", "headless verifier failure is recorded");
	} finally {
		env.cleanup();
	}
}
{
	const env = makeEnvironment({ hasUI: true, selection: "Skip verification" });
	try {
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", {
			runSingleAgent: async () => failed(),
		});
		assert.equal(env.outcomes.at(-1).status, "skipped");
	} finally {
		env.cleanup();
	}
}
{
	const env = makeEnvironment({ hasUI: true, selection: "Accept implementation as-is" });
	try {
		let call = 0;
		await runImplementationVerification(env.ctx, env.host, makeHandoff(), "Implemented.", {
			runSingleAgent: async () => ++call === 1 ? OK() : verdict(PARTIAL),
		});
		assert.equal(env.outcomes.at(-1).status, "accepted");
	} finally {
		env.cleanup();
	}
}
{
	const env = makeEnvironment({ config: { maxVerificationRepairs: 0 }, repoPlanSlug: "exhausted" });
	try {
		let call = 0;
		await runImplementationVerification(env.ctx, env.host, makeHandoff({ repoPlanSlug: "exhausted" }), "Implemented.", {
			runSingleAgent: async () => ++call === 1 ? OK() : verdict(PARTIAL),
		});
		assert.equal(env.outcomes.at(-1).status, "exhausted");
	} finally {
		env.cleanup();
	}
}

console.log("Verifier failover and terminal-outcome tests passed.");
