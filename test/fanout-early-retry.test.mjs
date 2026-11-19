import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const agentDir = mkdtempSync(path.join(tmpdir(), "moa-fanout-early-retry-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
mkdirSync(path.join(agentDir, "mf-plan"), { recursive: true });

after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const { runFanoutPhase } = await import("../src/moa/fanout.ts");
const { PROPOSER_RETRY_HEADER } = await import("../src/moa/planlessRetry.ts");
const { CancelRun } = await import("../src/runtime/cancelRun.ts");
const { MoaProgressWidget } = await import("../src/ui/moaProgressWidget.ts");
const { customForSelect } = await import("./helpers/select-dialog.mjs");

const refs = ["a", "b", "c", "d"].map((id) => ({ provider: "test", id }));
const resultMessage = (text) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const waitFor = async (predicate, message = "condition") => {
	for (let attempt = 0; attempt < 500; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.fail(`Timed out waiting for ${message}`);
};

function createLauncher() {
	const calls = [];
	let inFlight = 0;
	let peak = 0;
	const runSingleAgent = async (_cwd, _agents, agent, task, _workdir, signal, _onUpdate, model, _thinking, options = {}) => {
		const call = { agent, task, model, signal, retry: task.includes(PROPOSER_RETRY_HEADER), finish: undefined };
		calls.push(call);
		inFlight++;
		peak = Math.max(peak, inFlight);
		return await new Promise((resolve) => {
			let settled = false;
			const finish = (output) => {
				if (settled) return;
				settled = true;
				inFlight--;
				signal?.removeEventListener("abort", cancel);
				resolve({
					agent,
					agentSource: "project",
					task,
					exitCode: output === null ? 130 : 0,
					messages: output === null ? [] : [resultMessage(output)],
					stderr: "",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0, contextTokens: 321, turns: 1, toolCalls: 0 },
					...(output === null ? { stopReason: "aborted", cancelled: true } : { stopReason: "stop" }),
				});
			};
			const cancel = () => finish(null);
			call.finish = finish;
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
			options.onProgress?.({
				agent,
				agentSource: "project",
				task,
				exitCode: 0,
				messages: [],
				stderr: "",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: 0, contextTokens: 321, turns: 0, toolCalls: 0 },
			});
		});
	};
	return { calls, runSingleAgent, get inFlight() { return inFlight; }, get peak() { return peak; } };
}

function createScenario({ proposerRefs = refs.slice(0, 3), maxConcurrency = 3, selectAnswer, pickedRef } = {}) {
	const notices = [];
	const selections = [];
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	const tui = { requestRender() {}, terminal: { rows: 40, columns: 120 } };
	const registryModels = refs.map((ref) => ({
		...ref,
		name: ref.id,
		reasoning: true,
		contextWindow: 100_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}));
	let table;
	const select = async (prompt, choices) => {
		selections.push({ prompt, choices });
		return selectAnswer?.(prompt, choices) ?? choices[1];
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: agentDir,
		modelRegistry: {
			getAll: () => registryModels,
			getAvailable: () => registryModels,
			getRegisteredProviderIds: () => [],
			find: (provider, id) => registryModels.find((model) => model.provider === provider && model.id === id),
		},
		ui: {
			setWidget: (_key, factory) => {
				table?.dispose?.();
				table = factory ? factory(tui, theme) : undefined;
			},
			notify: (message, type) => notices.push({ message, type }),
			select,
			// The cancelled-slot prompt is the generated select dialog, answered by `select`. The
			// replacement picker is a generated dialog too; stand in for it by resolving the
			// outcome its component would have handed pi.
			custom: customForSelect(select, { fallback: async () => ({ ok: true, value: pickedRef }) }),
		},
	};
	const widget = new MoaProgressWidget(ctx, (ref) => ctx.modelRegistry.find(ref.provider, ref.id)?.contextWindow, {}, "early-retry-test");
	let activeObserveSession;
	const host = {
		pi: { sendUserMessage() {} },
		currentThinkingLevel: () => "medium",
		getPlanRepoSlug: () => "early-retry-test",
		getActiveObserveSession: () => activeObserveSession,
		setActiveObserveSession: (observe) => { activeObserveSession = observe; },
		persistState() {},
	};
	const session = { title: "", run: undefined, overlayOpen: false };
	const warnings = [];
	const launcher = createLauncher();
	const runPromise = runFanoutPhase({
		host,
		runContext: { observeSession: undefined, previousObserveSession: undefined },
		ctx,
		prompt: "make a plan",
		proposers: proposerRefs,
		proposerThinking: proposerRefs.map(() => undefined),
		session,
		widget,
		agents: [{ name: "moa-proposer", description: "fixture", systemPrompt: "", source: "project", tools: ["read"] }],
		warnIfMutated: async (phase) => { warnings.push(phase); },
		maxConcurrency,
		runSingleAgent: launcher.runSingleAgent,
	});
	return { ctx, host, widget, session, notices, selections, warnings, launcher, runPromise, get table() { return table; } };
}

const callFor = (scenario, model, retry = false) => scenario.launcher.calls.find((call) => call.model === model && call.retry === retry);
const finishAllExcept = (scenario, excluded, output = "## Plan\nuse the safe option") => {
	for (const call of scenario.launcher.calls) {
		if (call !== excluded && !call.signal?.aborted) call.finish?.(output);
	}
};

test("a planless proposer retries while siblings are still running and reuses its row", async () => {
	const scenario = createScenario();
	await waitFor(() => scenario.launcher.calls.length === 3, "initial proposer batch");
	const first = callFor(scenario, "test/a");
	first.finish("Which authentication flow should I use?");
	await waitFor(() => callFor(scenario, "test/a", true), "early retry");

	const retry = callFor(scenario, "test/a", true);
	assert.ok(!callFor(scenario, "test/b").signal.aborted && !callFor(scenario, "test/c").signal.aborted, "siblings remain in flight");
	assert.equal(scenario.launcher.inFlight, 3);
	assert.equal(scenario.launcher.peak, 3);
	assert.equal(scenario.widget.getStatus(0).state, "working");
	assert.equal(scenario.widget.progressRows()[0].statusText, "retrying: no plan produced");
	assert.equal(scenario.host.getActiveObserveSession().agents[0].task.includes(PROPOSER_RETRY_HEADER), true);
	assert.equal(scenario.host.getActiveObserveSession().agents[0].messages.length, 0);
	assert.equal(scenario.host.getActiveObserveSession().agents[0].state, "working");
	assert.equal(scenario.session.run.agents.length, 3);
	assert.equal(scenario.session.run.agents[0].label, "test/a");
	assert.equal(scenario.session.run.agents[0].state, "running");
	assert.equal(scenario.session.title, "MoA fan-out");
	assert.equal(scenario.session.getExtras(0).contextTokens, 321);
	assert.ok(scenario.notices.some(({ message }) => message === "MoA: retrying proposer 1 (test/a) — no plan produced."));

	retry.finish("## Plan\nretry result wins");
	callFor(scenario, "test/b").finish("## Plan\nproposal b");
	callFor(scenario, "test/c").finish("## Plan\nproposal c");
	const result = await scenario.runPromise;
	assert.equal(result.status, "continue");
	assert.equal(result.succeeded.find((proposal) => proposal.originalIndex === 0).plan, "## Plan\nretry result wins");
	assert.deepEqual(scenario.warnings, ["MoA proposer fan-out", "MoA proposer retry"]);
	scenario.widget.stopWidget();
});

test("follow-ups remain inside the configured cap and precede queued first attempts", async () => {
	for (const maxConcurrency of [1, 2]) {
		const scenario = createScenario({ maxConcurrency });
		await waitFor(() => scenario.launcher.calls.length === maxConcurrency, `initial batch at cap ${maxConcurrency}`);
		callFor(scenario, "test/a").finish("Could you clarify the request?");
		await waitFor(() => callFor(scenario, "test/a", true), `retry at cap ${maxConcurrency}`);
		assert.ok(scenario.launcher.peak <= maxConcurrency, `peak ${scenario.launcher.peak} exceeds cap ${maxConcurrency}`);
		if (maxConcurrency === 1) {
			assert.deepEqual(scenario.launcher.calls.map((call) => call.model), ["test/a", "test/a"]);
		} else {
			assert.deepEqual(scenario.launcher.calls.map((call) => call.model), ["test/a", "test/b", "test/a"]);
			assert.equal(callFor(scenario, "test/c"), undefined, "queued first attempt waits for a worker");
		}
		callFor(scenario, "test/a", true).finish("## Plan\nretry completed");
		if (maxConcurrency === 1) {
			await waitFor(() => callFor(scenario, "test/b"), "second proposer at cap 1");
			callFor(scenario, "test/b").finish("## Plan");
			await waitFor(() => callFor(scenario, "test/c"), "third proposer at cap 1");
		} else {
			await waitFor(() => callFor(scenario, "test/c"), "queued proposer at cap 2");
		}
		for (const call of scenario.launcher.calls) call.finish?.("## Plan\nproposal complete");
		await scenario.runPromise;
		scenario.widget.stopWidget();
	}
});

test("a planless follow-up runs only once and its result replaces the original slot", async () => {
	const scenario = createScenario({ proposerRefs: refs.slice(0, 2), maxConcurrency: 2 });
	await waitFor(() => scenario.launcher.calls.length === 2, "initial proposer batch");
	callFor(scenario, "test/a").finish("No plan in this first reply.");
	await waitFor(() => callFor(scenario, "test/a", true), "one retry");
	callFor(scenario, "test/a", true).finish("Still no plan, but this is the final retry result.");
	callFor(scenario, "test/b").finish("## Plan\nproposal b");
	const result = await scenario.runPromise;
	assert.equal(result.status, "continue");
	assert.equal(result.succeeded.find((proposal) => proposal.originalIndex === 0).plan, "Still no plan, but this is the final retry result.");
	assert.equal(scenario.launcher.calls.filter((call) => call.model === "test/a").length, 2, "no third attempt starts");
	assert.ok(!scenario.notices.some(({ message }) => /retrying \d+ proposer\(s\)/.test(message)), "early retries use per-slot notices");
	scenario.widget.stopWidget();
});

test("cancel-all and per-slot cancellation reach an in-flight early retry", async () => {
	{
		const scenario = createScenario();
		await waitFor(() => scenario.launcher.calls.length === 3, "initial proposer batch");
		callFor(scenario, "test/a").finish("Which option should I use?");
		await waitFor(() => callFor(scenario, "test/a", true), "early retry");
		scenario.session.run.cancelAll();
		const result = await scenario.runPromise;
		assert.equal(result.status, "cancelled");
		assert.ok(scenario.notices.some(({ message }) => message === "MoA run cancelled."));
		assert.equal(scenario.selections.length, 0, "cancel-all does not open the cancelled-slot prompt");
		assert.equal(scenario.widget.getStatus(0).state, "cancelled");
		assert.deepEqual(scenario.warnings, ["MoA proposer fan-out", "MoA proposer retry"]);
		assert.equal(scenario.session.run, undefined);
		scenario.widget.stopWidget();
	}
	{
		const scenario = createScenario();
		await waitFor(() => scenario.launcher.calls.length === 3, "initial proposer batch");
		callFor(scenario, "test/a").finish("Which option should I use?");
		await waitFor(() => callFor(scenario, "test/a", true), "early retry");
		scenario.session.run.cancel(0);
		finishAllExcept(scenario, callFor(scenario, "test/a", true));
		callFor(scenario, "test/a", true).finish("ignored after cancellation");
		const result = await scenario.runPromise;
		assert.equal(result.status, "continue");
		assert.deepEqual(result.succeeded.map((proposal) => proposal.originalIndex), [1, 2]);
		assert.equal(scenario.selections.length, 0, "a cancelled early retry drops quietly");
		scenario.widget.stopWidget();
	}
});

test("a cancelled proposer still follows the replacement prompt and post-batch retry path", async () => {
	const scenario = createScenario({
		selectAnswer: (_prompt, choices) => choices[0],
		pickedRef: { ref: refs[3], thinking: "low" },
	});
	await waitFor(() => scenario.launcher.calls.length === 3, "initial proposer batch");
	callFor(scenario, "test/a").finish("Which option should I use?");
	await waitFor(() => callFor(scenario, "test/a", true), "early retry");
	scenario.session.run.cancel(1);
	callFor(scenario, "test/a", true).finish("## Plan\nearly retry plan");
	callFor(scenario, "test/c").finish("## Plan\nproposal c");
	await waitFor(() => scenario.selections.length === 1, "cancelled-slot prompt");
	assert.equal(scenario.selections[0].prompt, "Proposer 2 (test/b) was cancelled — what next?");
	assert.deepEqual(scenario.selections[0].choices, ["Select a different model", "Continue without this proposer"]);
	await waitFor(() => callFor(scenario, "test/d"), "replacement proposer");
	const replacement = callFor(scenario, "test/d");
	assert.equal(replacement.retry, false, "replacement begins with a fresh proposer task");
	replacement.finish("Could you clarify the request?");
	await waitFor(() => callFor(scenario, "test/d", true), "replacement's post-batch retry");
	assert.equal(scenario.session.title, "MoA fan-out (retry)");
	assert.ok(scenario.notices.some(({ message }) => message === "MoA: retrying 1 proposer(s) — no plan produced."));
	callFor(scenario, "test/d", true).finish("## Plan\nreplacement retry plan");
	const result = await scenario.runPromise;
	assert.equal(result.status, "continue");
	assert.equal(result.succeeded.find((proposal) => proposal.originalIndex === 1).ref.id, "d");
	assert.equal(result.succeeded.find((proposal) => proposal.originalIndex === 1).plan, "## Plan\nreplacement retry plan");
	assert.deepEqual(scenario.warnings, ["MoA proposer fan-out", "MoA proposer retry", "MoA proposer replacement", "MoA proposer retry"]);
	scenario.widget.stopWidget();
});

test("continuing without a cancelled proposer keeps other early-retried plans", async () => {
	const scenario = createScenario({ selectAnswer: (_prompt, choices) => choices[1] });
	await waitFor(() => scenario.launcher.calls.length === 3, "initial proposer batch");
	callFor(scenario, "test/a").finish("Which option should I use?");
	await waitFor(() => callFor(scenario, "test/a", true), "early retry");
	scenario.session.run.cancel(1);
	callFor(scenario, "test/a", true).finish("## Plan\nearly retry plan");
	callFor(scenario, "test/c").finish("## Plan\nproposal c");
	await waitFor(() => scenario.selections.length === 1, "cancelled-slot prompt");
	assert.equal(scenario.selections[0].choices[1], "Continue without this proposer");
	const result = await scenario.runPromise;
	assert.equal(result.status, "continue");
	assert.deepEqual(result.succeeded.map((proposal) => proposal.originalIndex), [0, 2]);
	assert.equal(result.succeeded[0].plan, "## Plan\nearly retry plan");
	assert.equal(scenario.launcher.calls.some((call) => call.model === "test/d"), false, "dropping the slot does not start a replacement");
	scenario.widget.stopWidget();
});

test("CancelRun.rearm reuses a settled row and preserves individual and run-wide cancellation", () => {
	const run = new CancelRun();
	const original = run.add("test/a");
	let changes = 0;
	run.onChange(() => { changes++; });
	assert.equal(run.rearm(original.index), undefined, "an in-flight row cannot be re-armed");
	run.cancel(original.index);
	assert.equal(run.rearm(original.index), undefined, "a cancelling row cannot be re-armed");
	run.settle(original.index, "done");
	const oldController = run.agents[original.index].controller;
	const beforeRearm = changes;
	const signal = run.rearm(original.index);
	assert.ok(signal);
	assert.equal(run.agents[original.index].state, "running");
	assert.equal(changes, beforeRearm + 1, "re-arming notifies listeners");
	assert.equal(run.rearm(1), undefined, "out-of-range rows cannot be re-armed");
	oldController.abort();
	assert.equal(signal.aborted, false, "the previous attempt's controller does not cancel the follow-up");
	run.cancel(original.index);
	assert.equal(signal.aborted, true, "individual row cancellation reaches the follow-up");

	const allRun = new CancelRun();
	const allSlot = allRun.add("test/b");
	allRun.settle(allSlot.index, "done");
	const allSignal = allRun.rearm(allSlot.index);
	allRun.cancelAll();
	assert.equal(allSignal.aborted, true, "cancel-all reaches a re-armed row");
	assert.equal(allRun.rearm(allSlot.index), undefined, "cancel-all prevents further follow-ups");
});
