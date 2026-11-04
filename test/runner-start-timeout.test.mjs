import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const { runSingleAgent } = await import("../src/runtime/runner.ts");
const root = mkdtempSync(path.join(tmpdir(), "runner-start-timeout-"));
const agents = [{ name: "fixture", description: "fixture", systemPrompt: "", source: "project", tools: ["read"] }];
const scriptPath = path.join(root, "fake-pi.mjs");
const run = (script, startTimeoutMs) => {
	writeFileSync(scriptPath, script, "utf8");
	return runSingleAgent(
		root,
		agents,
		"fixture",
		"probe",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ piInvocation: { command: process.execPath, args: [scriptPath] }, startTimeoutMs, killTimeoutMs: 20 },
	);
};

try {
	const noReply = await run(
		`process.stderr.write("provider still connecting\\n"); setInterval(() => process.stderr.write("still waiting\\n"), 20);`,
		250,
	);
	assert.equal(noReply.stopReason, "error", JSON.stringify(noReply));
	assert.equal(noReply.assistantStarted, false, "the timeout records that no assistant turn began");
	assert.match(noReply.errorMessage, /verifier produced no response within 1s/);
	assert.match(noReply.stderr, /provider still connecting/);

	const firstAssistantStart = await run(
		`process.stdout.write(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [] } }) + "\\n"); setTimeout(() => process.exit(0), 450);`,
		300,
	);
	assert.equal(firstAssistantStart.exitCode, 0, JSON.stringify(firstAssistantStart));
	assert.equal(firstAssistantStart.stopReason, undefined, "an assistant message_start clears the deadline");
	assert.equal(firstAssistantStart.errorMessage, undefined);
	assert.equal(firstAssistantStart.assistantStarted, true);
	console.log("Runner first-response timeout tests passed.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
