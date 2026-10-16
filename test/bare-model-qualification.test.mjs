import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// mfPlanSubagent.ts transitively loads overlay modules that use TypeScript
// parameter properties, so execute this assertion script under Node's TS transform.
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

const { qualifyBareModelId } = await import("../src/moa/modelRuntime.ts");
const { registerMfPlanSubagentTool } = await import("../src/planning/tools/mfPlanSubagent.ts");

// Catalog order mirrors pi: several providers offer the same bare id. pi >= 1.3.0
// rejects `--model claude-haiku-4-5` as ambiguous when more than one is authenticated.
const catalog = [
	{ provider: "anthropic", id: "claude-haiku-4-5" },
	{ provider: "cursor", id: "claude-haiku-4-5" },
	{ provider: "ramp-router", id: "claude-haiku-4-5" },
	{ provider: "anthropic", id: "claude-sonnet-4-5" },
	{ provider: "ramp-router", id: "claude-sonnet-4-5" },
	{ provider: "openai", id: "gpt-5.5" },
];
const registryWith = (available) => ({ getAll: () => [...catalog], getAvailable: () => [...available] });

// --- Pure resolution -------------------------------------------------------

{
	const all = registryWith(catalog);
	assert.equal(qualifyBareModelId(all, "claude-haiku-4-5"), "anthropic/claude-haiku-4-5", "first available in catalog order wins");
	assert.equal(qualifyBareModelId(all, "Claude-Haiku-4-5"), "anthropic/claude-haiku-4-5", "ids match case-insensitively, as pi's resolver does");
	assert.equal(qualifyBareModelId(all, "cursor/claude-haiku-4-5"), "cursor/claude-haiku-4-5", "qualified refs pass through");
	assert.equal(qualifyBareModelId(all, "unknown-model"), "unknown-model", "unknown ids are left for the child to report");
	assert.equal(qualifyBareModelId(all, "claude-haiku-4-5:high"), "claude-haiku-4-5:high", "suffixed ids are left for the child to parse");
}
{
	// A credentialed provider beats catalog order.
	const onlyCursor = registryWith([catalog[1]]);
	assert.equal(qualifyBareModelId(onlyCursor, "claude-haiku-4-5"), "cursor/claude-haiku-4-5");
	// No credentials at all: catalog order, matching pi before 1.3.0.
	assert.equal(qualifyBareModelId(registryWith([]), "claude-haiku-4-5"), "anthropic/claude-haiku-4-5");
}
{
	// Registries without the methods (older hosts, stale contexts) never block a spawn.
	assert.equal(qualifyBareModelId({}, "claude-haiku-4-5"), "claude-haiku-4-5");
	const throwing = { getAll: () => { throw new Error("stale"); }, getAvailable: () => { throw new Error("stale"); } };
	assert.equal(qualifyBareModelId(throwing, "claude-haiku-4-5"), "claude-haiku-4-5");
}

// --- Tool execution: what reaches the child's --model ------------------------

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempRoot = mkdtempSync(path.join(tmpdir(), "mf-plan-bare-model-test-"));

const host = {
	isEnabled: () => true,
	isAskUserQuestionActive: () => false,
	currentThinkingLevel: () => "medium",
	getActiveCancelSession: () => undefined,
	setActiveCancelSession: () => {},
};

function createCtx(model) {
	return {
		mode: "rpc",
		hasUI: false,
		cwd: tempRoot,
		model,
		modelRegistry: {
			...registryWith(catalog),
			getRegisteredProviderIds: () => [],
			find: (provider, id) => catalog.find((entry) => entry.provider === provider && entry.id === id),
		},
		ui: {
			notify: () => {},
			setWidget: () => {},
			onTerminalInput: () => () => {},
			theme: { fg: (_color, text) => text },
		},
	};
}

const ok = (agent) => ({
	agent,
	agentSource: "user",
	task: "t",
	exitCode: 0,
	messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
	stderr: "",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0, turns: 1, toolCalls: 0 },
	stopReason: "stop",
});

function register(calls) {
	let tool;
	registerMfPlanSubagentTool({ registerTool: (definition) => { tool = definition; } }, host, {
		runSingleAgent: async (_cwd, _agents, agentName, _task, _taskCwd, _signal, _onUpdate, model, thinking) => {
			calls.push({ agent: agentName, model, thinking });
			return ok(agentName);
		},
		runParallelAgents: async (_cwd, _agents, tasks) => {
			for (const task of tasks) calls.push({ agent: task.agent, model: task.model, thinking: task.thinking });
			return tasks.map((task) => ok(task.agent));
		},
	});
	return tool;
}

try {
	process.env.PI_CODING_AGENT_DIR = path.join(tempRoot, "agent");
	const shippedExplore = readFileSync(path.resolve(import.meta.dirname, "../agents/moa-explore.md"), "utf8");
	assert.match(shippedExplore, /^model: claude-haiku-4-5$/m, "fixture assumption: the shipped explore default is a bare id");

	// Single mode: moa-explore's shipped bare id reaches the child qualified; its
	// thinking is left unset so the frontmatter level still applies.
	{
		const calls = [];
		await register(calls).execute("c1", { agent: "moa-explore", task: "map" }, undefined, undefined, createCtx(undefined));
		assert.deepEqual(calls, [{ agent: "moa-explore", model: "anthropic/claude-haiku-4-5", thinking: undefined }]);
	}

	// Parallel mode: mf-plan still follows the session model; moa-explore is qualified.
	{
		const calls = [];
		await register(calls).execute(
			"c2",
			{ tasks: [{ agent: "moa-explore", task: "a" }, { agent: "mf-plan", task: "b" }] },
			undefined,
			undefined,
			createCtx({ provider: "openai", id: "gpt-5.5" }),
		);
		assert.deepEqual(calls, [
			{ agent: "moa-explore", model: "anthropic/claude-haiku-4-5", thinking: undefined },
			{ agent: "mf-plan", model: "openai/gpt-5.5", thinking: "medium" },
		]);
	}

	// Without a session model, mf-plan's bare frontmatter fallback is qualified too.
	{
		const calls = [];
		await register(calls).execute("c3", { agent: "mf-plan", task: "plan" }, undefined, undefined, createCtx(undefined));
		assert.deepEqual(calls, [{ agent: "mf-plan", model: "anthropic/claude-sonnet-4-5", thinking: undefined }], "mf-plan's frontmatter fallback reaches the child provider-qualified");
	}

	// A frontmatter model that is already qualified is not overridden.
	{
		const installed = path.join(tempRoot, "agent", "agents", "moa-explore.md");
		writeFileSync(installed, readFileSync(installed, "utf8").replace(/^model: .*$/m, "model: cursor/claude-haiku-4-5"));
		const calls = [];
		await register(calls).execute("c4", { agent: "moa-explore", task: "map" }, undefined, undefined, createCtx(undefined));
		assert.deepEqual(calls, [{ agent: "moa-explore", model: undefined, thinking: undefined }]);
	}
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("Bare model id qualification tests passed.");
