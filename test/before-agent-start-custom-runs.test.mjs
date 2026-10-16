import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// src/index.ts transitively loads overlay modules that use TypeScript parameter
// properties, so execute this assertion script under Node's TS transform.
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

const { default: mfPlanExtension } = await import("../src/index.ts");
const { PLAN_EXIT_CONTEXT_TYPE, PLAN_MODE_CONTEXT_TYPE, PLAN_ONLY_REGISTERED_TOOLS } = await import("../src/planning/tools/shared.ts");
const USER_TOOLS = ["read", "write", "edit"];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempRoot = mkdtempSync(path.join(tmpdir(), "mf-plan-before-agent-start-custom-test-"));

let activeTools = [...USER_TOOLS, "enter_plan_mode"];
const tools = new Map();
const handlers = new Map();
const fakePi = {
	getThinkingLevel: () => "medium",
	getAllTools: () => [...USER_TOOLS.map((name) => ({ name })), ...[...tools.keys()].map((name) => ({ name }))],
	getActiveTools: () => [...activeTools],
	setActiveTools: (names) => { activeTools = [...names]; },
	appendEntry: () => {},
	registerFlag: () => {},
	registerCommand: () => {},
	registerShortcut: () => {},
	registerTool: (tool) => {
		tools.set(tool.name, tool);
		if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
	},
	on: (event, handler) => { handlers.set(event, handler); },
	getFlag: () => false,
	sendUserMessage: () => {},
	events: { on: () => () => {}, emit: () => {} },
};
let sessionEntries = [];
const ctx = {
	hasUI: false,
	mode: "rpc",
	cwd: tempRoot,
	model: { provider: "test", id: "model" },
	ui: {
		notify: () => {},
		setStatus: () => {},
		theme: { fg: (_color, text) => text },
	},
	sessionManager: { getEntries: () => sessionEntries },
};

// pi >= 1.2 event shapes. Older hosts send neither field (covered by `{}` below).
const userRun = { type: "before_agent_start", messageType: "user", prompt: "next step" };
const customRun = {
	type: "before_agent_start",
	messageType: "custom",
	message: { role: "custom", customType: "other-extension", content: "ping", display: false },
};
const beforeAgentStart = (event) => handlers.get("before_agent_start")(event, ctx);

try {
	process.env.PI_CODING_AGENT_DIR = path.join(tempRoot, "agent");
	mfPlanExtension(fakePi);

	// A session that left plan mode and still owes the model its exit reminder.
	sessionEntries = [{ type: "custom", customType: "mf-plan", data: { enabled: false, needsExitReminder: true } }];
	await handlers.get("session_start")({}, ctx);

	// Another extension's triggered run gets nothing and leaves the latch armed,
	// but a leaked plan-only loadout is still repaired on that turn.
	activeTools.push(...PLAN_ONLY_REGISTERED_TOOLS);
	assert.equal(await beforeAgentStart(customRun), undefined, "custom runs receive no exit reminder");
	for (const name of PLAN_ONLY_REGISTERED_TOOLS) assert.ok(!activeTools.includes(name), `${name} must be inactive after a custom run`);

	const reminder = await beforeAgentStart(userRun);
	assert.equal(reminder?.message?.customType, PLAN_EXIT_CONTEXT_TYPE, "the user's next prompt still carries the exit reminder");
	assert.equal(await beforeAgentStart({}), undefined, "the reminder is delivered once; legacy events count as user runs");

	// In plan mode, user and legacy runs get plan instructions; custom runs do not.
	sessionEntries = [{ type: "custom", customType: "mf-plan", data: { enabled: true, toolsBeforePlanMode: [...USER_TOOLS, "enter_plan_mode"] } }];
	await handlers.get("session_start")({}, ctx);
	assert.equal(await beforeAgentStart(customRun), undefined, "custom runs receive no plan instructions");
	assert.equal((await beforeAgentStart(userRun))?.message?.customType, PLAN_MODE_CONTEXT_TYPE);
	assert.equal((await beforeAgentStart({}))?.message?.customType, PLAN_MODE_CONTEXT_TYPE, "hosts without messageType keep the instructions");

	await handlers.get("session_shutdown")({ reason: "test" }, ctx);
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}

console.log("before_agent_start custom-run gating tests passed.");
