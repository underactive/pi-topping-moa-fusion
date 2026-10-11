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
const agentDir = mkdtempSync(path.join(tmpdir(), "moa-legacy-settle-verification-"));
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
		ui: {
			notify: (msg, type) => notices.push({ msg, type }),
			setStatus: () => {},
			theme: { fg: (_color, text) => text },
		},
	};
	const controller = createPlanModeController(fakePi());
	// An empty plan with an unreadable planFilePath lets a dispatched verification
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

	// Hosts before pi 0.87 never fire agent_before_settle, so a normal completion
	// must dispatch verification without that boundary.
	controller.onAgentSettled({ type: "agent_settled" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(
		notices.some((n) => /Verification skipped/.test(n.msg)),
		"a normal completion dispatches verification on a host with no before-settle boundary",
	);
	controller.onSessionShutdown({ reason: "test" });
	console.log("Legacy settle verification tests passed.");
} finally {
	rmSync(agentDir, { recursive: true, force: true });
}
