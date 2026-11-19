import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

const { createPlanModeController } = await import("../src/planning/planMode.ts");
const { getRepoPlanDirectory, saveRepoPlanFile } = await import("../src/planning/planFile.ts");
const { loadMoaConfig, saveMoaConfig } = await import("../src/config/settings.ts");
const { runImplementationVerification } = await import("../src/moa/verification.ts");
const { routeSelectPrompts } = await import("./helpers/select-dialog.mjs");
const mfPlanExtension = (await import("../src/index.ts")).default;

const tempRoot = mkdtempSync(path.join(tmpdir(), "mf-plan-verify-command-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = path.join(tempRoot, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const VERIFIER = { provider: "test", id: "verifier" };
const SESSION_MODEL = { provider: "test", id: "session" };
const PICKED_VERIFIER = { provider: "test", id: "picked-verifier" };

function freshConfig(overrides = {}) {
	saveMoaConfig({ ...loadMoaConfig(), verifier: undefined, synthesizer: undefined, ...overrides });
}

function fakePi() {
	const commands = new Map();
	const handlers = new Map();
	const sentMessages = [];
	let activeTools = ["read", "write"];
	return {
		commands,
		handlers,
		sentMessages,
		pi: {
			getThinkingLevel: () => "medium",
			getAllTools: () => [{ name: "read" }, { name: "write" }],
			getActiveTools: () => activeTools,
			setActiveTools: (tools) => { activeTools = tools; },
			appendEntry: () => {},
			getFlag: () => false,
			on: (name, handler) => { handlers.set(name, handler); return () => {}; },
			registerFlag: () => {},
			registerCommand: (name, options) => commands.set(name, options),
			registerShortcut: () => {},
			registerTool: (tool) => { if (tool?.name) handlers.set(`tool:${tool.name}`, tool); },
			sendMessage: (message, options) => { sentMessages.push({ message, options }); },
			sendUserMessage: async () => {},
		},
	};
}

function fakeContext(root, options = {}) {
	const notices = [];
	const selections = [];
	const confirmations = [];
	let customCalls = 0;
	const modelRegistry = {
		getAvailable: () => [{ provider: PICKED_VERIFIER.provider, id: PICKED_VERIFIER.id, name: "Picked verifier", reasoning: true }],
		getRegisteredProviderIds: () => [],
		find: () => undefined,
		hasConfiguredAuth: () => true,
	};
	const ctx = {
		cwd: root,
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "print",
		model: options.model ?? SESSION_MODEL,
		modelRegistry,
		isIdle: () => options.idle ?? true,
		sessionManager: { getEntries: () => [], getBranch: () => [] },
		ui: {
			notify: (message, type) => notices.push({ message: String(message), type }),
			setStatus: () => {},
			setWidget: () => {},
			select: async (title, items) => {
				selections.push({ title, items });
				if (options.select) return options.select(title, items);
				return options.selectedPlan ?? items[0];
			},
			confirm: async (title, message) => {
				confirmations.push({ title, message });
				return options.confirm ?? true;
			},
			editor: async () => undefined,
			// The verifier picker is a generated dialog mounted through ui.custom; stand in
			// for it by resolving the outcome its component would have handed pi.
			custom: async () => {
				customCalls++;
				return { ok: true, value: options.customResult ?? { ref: PICKED_VERIFIER, thinking: "high" } };
			},
			theme: { fg: (_color, text) => text, bg: (_color, text) => text },
		},
	};
	routeSelectPrompts(ctx.ui);
	return {
		ctx,
		notices,
		selections,
		confirmations,
		customCalls: () => customCalls,
	};
}

function createHarness(root, options = {}) {
	const pi = fakePi();
	const calls = [];
	const runVerification = options.runVerification ?? (async (ctx, host, handoff, report) => {
		calls.push({ ctx, host, handoff, report, slug: host.getPlanRepoSlug() });
	});
	const controller = createPlanModeController(pi.pi, { runVerification });
	const ui = fakeContext(root, options);
	return { ...pi, ...ui, controller, calls };
}

function handoff(overrides = {}) {
	return {
		plan: "# Approved plan\n\n1. Implement the reviewed change.",
		planFilePath: path.join(tempRoot, "approved-plan.md"),
		model: SESSION_MODEL,
		verifier: VERIFIER,
		verificationCriteria: "## Verification Criteria\n- **C1:** The feature is present — src/feature.ts",
		verificationRepairs: 1,
		timestamp: Date.now(),
		...overrides,
	};
}

const boundary = () => ({
	type: "agent_before_settle",
	entries: [],
	continue: false,
	context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
	outcome: "completed",
});

const childLaunch = {
	type: "tool_execution_end",
	toolCallId: "subagent-1",
	toolName: "subagent",
	args: {},
	result: { details: { mode: "single", results: [], asyncId: "child-1" } },
	isError: false,
};

try {
	freshConfig();

	// The registered command routes into verifyNow and exposes the intended UX.
	{
		const integration = fakePi();
		mfPlanExtension(integration.pi);
		const command = integration.commands.get("mf-plan-verify");
		assert.equal(typeof command?.handler, "function");
		assert.match(command.description, /without re-implementing/);
		const ui = fakeContext(tempRoot);
		await command.handler("", ui.ctx);
		assert.ok(ui.notices.some(({ message }) => /No approved plan found/.test(message)));
	}

	// No saved plan and a declined saved-plan review both start no verification.
	{
		const noPlan = createHarness(tempRoot);
		await noPlan.controller.verifyNow(noPlan.ctx);
		assert.equal(noPlan.calls.length, 0);
		assert.ok(noPlan.notices.some(({ message }) => /No approved plan found/.test(message)));
	}
	{
		const slug = "review-declined";
		saveRepoPlanFile("# Saved plan", tempRoot, slug, "plan");
		const declined = createHarness(tempRoot, { confirm: false, selectedPlan: slug });
		await declined.controller.verifyNow(declined.ctx);
		assert.equal(declined.calls.length, 0, "a declined content review starts no verification");
		assert.equal(declined.confirmations.length, 1);
		assert.match(declined.confirmations[0].message, /Review before approving/);
		assert.ok(declined.notices.some(({ message }) => /Plan not approved/.test(message)));
	}

	// The active in-session handoff dispatches with its repair budget intact and
	// without inventing a baseline. A configured verifier does not open a picker.
	{
		freshConfig({ verifier: VERIFIER });
		const harness = createHarness(tempRoot);
		harness.controller.setImplementationHandoff(handoff({ baselineCommit: undefined }));
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.calls.length, 1);
		assert.equal(harness.calls[0].handoff.verificationRepairs, 1);
		assert.equal(harness.calls[0].handoff.baselineCommit, undefined);
		assert.equal(harness.customCalls(), 0, "the verifier picker is not shown when a verifier is configured");
	}

	// A verifier picker is available in TUI only when no verifier is configured;
	// its selection is stored on this handoff, not saved to settings.
	{
		freshConfig();
		const harness = createHarness(tempRoot, { mode: "tui" });
		harness.controller.setImplementationHandoff(handoff({ verifier: undefined }));
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.customCalls(), 1);
		assert.deepEqual(harness.calls[0].handoff.verifier, PICKED_VERIFIER);
		assert.equal(loadMoaConfig().verifier, undefined);
	}

	// A deferred settle is an explicit override: it retains the implementer's
	// report, resets delegated tracking, and starts verification while idle.
	{
		freshConfig({ verifier: VERIFIER });
		const harness = createHarness(tempRoot);
		harness.controller.setImplementationHandoff(handoff());
		harness.controller.markImplementationPending(harness.ctx);
		harness.controller.onToolExecutionEnd(childLaunch, harness.ctx);
		harness.controller.onMessageEnd({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: "Integrated the delegated implementation." },
		}, harness.ctx);
		harness.controller.onAgentBeforeSettle(boundary(), harness.ctx);
		harness.controller.onAgentSettled({ type: "agent_settled", aborted: false }, harness.ctx);
		assert.equal(harness.controller.isImplementationPending(), true);
		assert.ok(harness.notices.some(({ message }) => /delegated subagent run/.test(message)));

		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.controller.isImplementationPending(), false);
		assert.equal(harness.calls.length, 1);
		assert.equal(harness.calls[0].report, "Integrated the delegated implementation.");
		assert.equal(harness.notices.some(({ message }) => /wait for it to finish before verifying/.test(message)), false);
	}

	// Do not override outstanding work before settle; active-turn, MoA-run, and
	// already-in-flight guards remain in force.
	{
		freshConfig({ verifier: VERIFIER });
		const harness = createHarness(tempRoot);
		harness.controller.setImplementationHandoff(handoff());
		harness.controller.markImplementationPending(harness.ctx);
		harness.controller.onToolExecutionEnd(childLaunch, harness.ctx);
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.calls.length, 0);
		assert.ok(harness.notices.some(({ message }) => /Delegated work is still in progress/.test(message)));
	}
	{
		freshConfig({ verifier: VERIFIER });
		const harness = createHarness(tempRoot, { idle: false });
		harness.controller.setImplementationHandoff(handoff());
		harness.controller.markImplementationPending(harness.ctx);
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.calls.length, 0);
		assert.ok(harness.notices.some(({ message }) => /implementation is still running/.test(message)));
	}
	{
		freshConfig({ verifier: VERIFIER });
		const harness = createHarness(tempRoot);
		harness.controller.setImplementationHandoff(handoff());
		harness.controller.setActiveCancelSession({ title: "MoA run", run: {} });
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.calls.length, 0);
		assert.ok(harness.notices.some(({ message }) => /MoA run is in progress/.test(message)));
	}
	{
		freshConfig({ verifier: VERIFIER });
		let release;
		const harness = createHarness(tempRoot, {
			runVerification: async (ctx, host, currentHandoff, report) => {
				harness.calls.push({ ctx, host, handoff: currentHandoff, report, slug: host.getPlanRepoSlug() });
				await new Promise((resolve) => { release = resolve; });
			},
		});
		harness.controller.setImplementationHandoff(handoff());
		await harness.controller.verifyNow(harness.ctx);
		await harness.controller.verifyNow(harness.ctx);
		assert.equal(harness.calls.length, 1);
		assert.ok(harness.notices.some(({ message }) => /already in progress/.test(message)));
		release();
		await new Promise((resolve) => setImmediate(resolve));
	}

	// An approved saved plan reuses its slug for checklist lookup and report
	// persistence. The verifier input contains that checklist, and the new
	// handoff has no fabricated baseline commit.
	{
		freshConfig({ verifier: VERIFIER });
		const slug = "reviewed-saved-plan";
		const criteria = "## Verification Criteria\n- **C1:** Read the feature from the saved plan — src/feature.ts";
		saveRepoPlanFile("# Reviewed saved plan\n\n1. Implement the reviewed change.", tempRoot, slug, "plan");
		saveRepoPlanFile(criteria, tempRoot, slug, "criteria");
		let taskText = "";
		let dispatchedHandoff;
		let resolveVerification;
		const verificationDone = new Promise((resolve) => { resolveVerification = resolve; });
		const runVerification = async (ctx, host, currentHandoff, report) => {
			dispatchedHandoff = currentHandoff;
			const success = (text) => ({
				cancelled: false,
				exitCode: 0,
				stopReason: "stop",
				messages: [{ role: "assistant", content: [{ type: "text", text }] }],
			});
			let call = 0;
			try {
				await runImplementationVerification(ctx, host, currentHandoff, report, {
					runSingleAgent: async (...args) => {
						call++;
						if (call === 1) return success("ok");
						taskText = args[3];
						return success("## Criteria Verdicts\n- **C1:** pass — src/feature.ts:10\n\n## Verification Result\n**Verdict:** complete\n**Summary:** The saved plan criterion is satisfied.");
					},
				});
			} finally {
				resolveVerification();
			}
		};
		const harness = createHarness(tempRoot, { selectedPlan: slug, runVerification });
		await harness.controller.verifyNow(harness.ctx);
		await verificationDone;
		assert.equal(harness.confirmations.length, 1, "the saved plan is explicitly reviewed before verification");
		assert.match(taskText, /Read the feature from the saved plan/);
		assert.equal(dispatchedHandoff.repoPlanSlug, slug);
		assert.equal(dispatchedHandoff.baselineCommit, undefined);
		const reportPath = path.join(getRepoPlanDirectory(tempRoot), `${slug}__verification.md`);
		assert.equal(existsSync(reportPath), true, "verification report is persisted under the selected saved-plan slug");
		assert.match(harness.sentMessages.map(({ message }) => message.content).join("\n"), /No verification is pending\./);
	}

	console.log("/mf-plan-verify command and controller tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
