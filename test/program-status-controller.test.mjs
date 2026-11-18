import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const { createPlanModeController } = await import("../src/planning/planMode.ts");
const { ProgramStatusBridge } = await import("../src/ui/programStatus.ts");
const { MoaProgressWidget } = await import("../src/ui/moaProgressWidget.ts");
const { CancelRun } = await import("../src/runtime/cancelRun.ts");
const { registerExitPlanModeTool } = await import("../src/planning/tools/exitPlanMode.ts");
const { writePlan } = await import("../src/planning/planFile.ts");

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-program-status-controller-test-"));
process.env.PI_CODING_AGENT_DIR = path.join(tempRoot, "agent");

function makePi() {
	let activeTools = ["read", "write"];
	const eventHandlers = new Map();
	const tools = new Map();
	return {
		tools,
		registerTool: (tool) => tools.set(tool.name, tool),
		sendUserMessage: () => {},
		getThinkingLevel: () => "medium",
		getAllTools: () => [{ name: "read" }, { name: "write" }],
		getActiveTools: () => activeTools,
		setActiveTools: (tools) => { activeTools = [...tools]; },
		appendEntry: () => {},
		getFlag: () => false,
		getSessionName: () => "Status test session",
		events: {
			on: (name, handler) => { eventHandlers.set(name, handler); return () => eventHandlers.delete(name); },
			emit: (name, payload) => eventHandlers.get(name)?.(payload),
		},
	};
}

function makeContext({ mode = "tui", withSetWidget = true, reports = [], idle = { value: true } } = {}) {
	const theme = { fg: (_color, text) => text };
	const ui = {
		notify: () => {},
		setStatus: () => {},
		theme,
	};
	if (withSetWidget) {
		ui.setWidget = (_key, factory) => {
			if (typeof factory === "function") {
				factory({ terminal: { setProgramStatus: (status) => reports.push(status) } }, theme);
			}
		};
	}
	return {
		hasUI: true,
		cwd: tempRoot,
		mode,
		isIdle: () => idle.value,
		sessionManager: { getEntries: () => [] },
		ui,
	};
}

const waitForTick = () => new Promise((resolve) => setTimeout(resolve, 250));

try {
	const reports = [];
	const idle = { value: true };
	const ctx = makeContext({ reports, idle });
	const pi = makePi();
	const controller = createPlanModeController(pi, {
		programStatus: new ProgramStatusBridge({ restingGraceMs: 0, piReportSettleMs: 0 }),
	});

	try {
		await controller.onSessionStart({}, ctx);

		controller.setActiveCancelSession({ title: "Plan agents", run: new CancelRun(), overlayOpen: false });
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "working", "a running cancel session reports Working");

		const widget = new MoaProgressWidget(ctx);
		assert.equal(widget.isWaitingForUser(), false, "an unmounted widget is not considered a user wait");
		controller.setActiveCancelSession({ title: "Plan agents", run: undefined, overlayOpen: false });
		controller.moaRunHost.setRunningProgressWidget(widget);
		widget.pauseElapsed();
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "blocked", "a paused MoA widget reports Blocked");

		widget.resumeElapsed();
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "working", "resuming the widget reports Working through the handoff gap");

		controller.moaRunHost.setRunningProgressWidget(undefined);
		controller.setActiveCancelSession(undefined);
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "done", "clearing the run reports finished");

		idle.value = false;
		pi.events.emit("rpiv:ask-user:blocked", { active: true });
		await waitForTick();
		assert.equal(controller.isAskUserQuestionActive(), true);
		assert.equal(reports.at(-1)?.state, "blocked", "a pending questionnaire overrides pi's active-turn status");

		pi.events.emit("rpiv:ask-user:blocked", { active: false });
		assert.equal(controller.isAskUserQuestionActive(), false, "answering the questionnaire releases the attention override");
		assert.equal(reports.at(-1)?.state, "working", "answering clears Blocked immediately while pi resumes");
		controller.markImplementationPending(ctx);
		const beforePiTurn = reports.length;
		await waitForTick();
		assert.equal(reports.length, beforePiTurn, "pi owns status during its implementation turn");

		idle.value = true;
		controller.onAgentSettled({ type: "agent_settled", aborted: false }, ctx);
		await waitForTick();
		assert.equal(reports.length, beforePiTurn, "pi's settled report is not replaced when no MoA follow-up runs");

		// exit_plan_mode opens the Proposed Plan overlay inside the model's pi turn.
		registerExitPlanModeTool(pi, controller);
		await controller.enterFromTool(ctx, undefined);
		controller.setPlanRepoSlug("status-test-plan");
		writePlan("# Plan\n\n1. Do the thing.\n");
		let answerReview;
		ctx.ui.custom = () => new Promise((resolve) => { answerReview = resolve; });
		idle.value = false;
		const exitCall = pi.tools.get("exit_plan_mode").execute("exit", {}, undefined, undefined, ctx);
		await waitForTick();
		assert.equal(typeof answerReview, "function", "exit_plan_mode opens the plan review overlay");
		assert.deepEqual(
			reports.at(-1),
			{ state: "blocked", kind: "question", message: "MoA Fusion is waiting for you", app: "pi" },
			"the Proposed Plan overlay reports Blocked during exit_plan_mode's pi turn",
		);
		// The review is a generated dialog mounted through ui.custom: pi receives the outcome its component hands `done`.
		answerReview({ ok: true, value: "keep" });
		const exitResult = await exitCall;
		assert.equal(exitResult.structuredContent?.status, "keep_planning");
		assert.equal(reports.at(-1)?.state, "working", "answering the plan review hands Working back to pi's turn");
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "working", "pi keeps status ownership after the plan review closes");
		delete ctx.ui.custom;
		idle.value = true;
		controller.onAgentSettled({ type: "agent_settled", aborted: false }, ctx);

		const release = controller.holdWork();
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "working", "a work hold reports Working before pending state starts");
		release();
		release();
		await waitForTick();
		assert.equal(reports.at(-1)?.state, "done", "an idempotently released hold allows the run to finish");
	} finally {
		controller.onSessionShutdown({ reason: "test" });
	}

	for (const options of [
		{ mode: "tui", withSetWidget: false },
		{ mode: "json", withSetWidget: true },
	]) {
		const inertReports = [];
		const inertCtx = makeContext({ ...options, reports: inertReports });
		const controllerWithoutTerminal = createPlanModeController(makePi(), {
			programStatus: new ProgramStatusBridge({ restingGraceMs: 0 }),
		});
		try {
			await assert.doesNotReject(controllerWithoutTerminal.onSessionStart({}, inertCtx));
			controllerWithoutTerminal.setActiveCancelSession({ title: "Plan agents", run: new CancelRun(), overlayOpen: false });
			await waitForTick();
			assert.deepEqual(inertReports, [], "unsupported or non-TUI contexts do not report status");
		} finally {
			controllerWithoutTerminal.onSessionShutdown({ reason: "test" });
		}
	}

	console.log("program status controller tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
