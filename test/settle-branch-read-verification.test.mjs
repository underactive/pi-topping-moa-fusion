import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
const agentDir = mkdtempSync(path.join(tmpdir(), "moa-settle-branch-read-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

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

try {
	const notices = [];
	const ctx = {
		cwd: agentDir,
		isIdle: () => true,
		sessionManager: {
			getBranch: () => [null],
		},
		ui: {
			notify: (msg, type) => notices.push({ msg, type }),
			setStatus: () => {},
			theme: { fg: (_color, text) => text },
		},
	};
	const controller = createPlanModeController(fakePi());
	// A malformed branch entry throws during boundary processing after verification
	// eligibility is recorded. The missing plan file makes dispatch observable.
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

	// Boundary processing errors must not withhold permission already earned by
	// a normal completion.
	controller.onAgentBeforeSettle({
		type: "agent_before_settle",
		entries: [],
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
		outcome: "completed",
	}, ctx);
	controller.onAgentSettled({ type: "agent_settled" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(
		notices.some((n) => /Verification skipped/.test(n.msg)),
		"a boundary processing error must not veto verification",
	);
	controller.onSessionShutdown({ reason: "test" });
	console.log("Settle branch-read verification tests passed.");
} finally {
	rmSync(agentDir, { recursive: true, force: true });
}
