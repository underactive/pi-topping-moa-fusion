import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

// Execute under Node's TS transform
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

// Keep persisted MoA settings out of the real ~/.pi/agent.
const agentDir = mkdtempSync(path.join(tmpdir(), "moa-verification-without-boundary-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

const { createPlanModeController } = await import("../src/planning/planMode.ts");

const VERIFIER = { provider: "google", id: "gemini-3-pro" };

function fakePi() {
	return {
		getThinkingLevel: () => "medium",
		getAllTools: () => [{ name: "read" }, { name: "write" }],
		getActiveTools: () => ["read", "write"],
		setActiveTools: () => {},
		appendEntry: () => {},
		getFlag: () => false,
		sendUserMessage: async () => {},
	};
}

test("a normal completion dispatches verification on a host with no before-settle boundary", async () => {
	const notices = [];
	const ctx = {
		cwd: agentDir,
		ui: {
			notify: (msg, type) => notices.push({ msg, type }),
			setStatus: () => {},
			theme: { fg: (_color, text) => text },
		},
	};
	const controller = createPlanModeController(fakePi());
	// An empty plan with a missing planFilePath lets a dispatched verification
	// stop at its plan check, before any verifier subprocess is spawned.
	controller.setImplementationHandoff({
		plan: "",
		planFilePath: path.join(agentDir, "missing-plan.md"),
		verifier: VERIFIER,
		timestamp: Date.now(),
	});
	controller.markImplementationPending(ctx);
	controller.onMessageEnd({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "Implemented the plan." }],
			usage: { input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500, cost: { total: 0 } },
		},
	}, ctx);

	// Hosts without agent_before_settle (pi before 0.87) never call onAgentBeforeSettle,
	// so verification dispatch must not depend on that boundary having run.
	controller.onAgentSettled({ type: "agent_settled" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(
		notices.some((n) => /Verification skipped/.test(n.msg)),
		"a normal completion dispatches verification without a before-settle boundary",
	);
	controller.onSessionShutdown({ reason: "test" });
});
