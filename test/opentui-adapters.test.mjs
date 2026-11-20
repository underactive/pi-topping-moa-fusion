import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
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

import { CHAT_VALUE } from "../src/moa/conflicts.ts";
import {
	DIALOG_HEIGHT,
	DIALOG_MAX_HEIGHT,
	DIALOG_WIDTH,
	cancelDialogAgents,
	conflictAnswerOf,
	fromDialogRosters,
	moaPickOf,
	openPromptEditorDialog,
	pickResultOf,
	planReviewDialogProps,
	preflightDialogRosters,
	reviewDecisionOf,
	settingsDraftOf,
	slotsOutOf,
	stateOfSettingsDraft,
	terminalSizeOf,
	toDialogConflicts,
	toDialogRosters,
	VIEWER_MAX,
	viewerSize,
} from "../src/ui/moa-dialogs.ts";

test("every dialog's full size is at least 80x24 and may take the whole terminal", () => {
	for (const [name, width] of Object.entries(DIALOG_WIDTH)) assert.ok(width >= 80, `${name} is ${width} wide`);
	for (const [name, height] of Object.entries(DIALOG_HEIGHT)) assert.ok(height >= 24, `${name} is ${height} tall`);
	assert.equal(DIALOG_MAX_HEIGHT, 1);
});

test("a markdown viewer takes 90% of the terminal it opens in, capped, and never under 80x24", () => {
	assert.deepEqual(VIEWER_MAX, { width: 140, height: 60 });
	assert.deepEqual(viewerSize({ columns: 120, rows: 40 }), { width: 108, height: 36 }, "90% of a mid-size terminal");
	assert.deepEqual(viewerSize({ columns: 260, rows: 86 }), { width: 140, height: 60 }, "a wide, tall terminal stops at the cap");
	assert.deepEqual(viewerSize({ columns: 200, rows: 30 }), { width: 140, height: 27 }, "each dimension is capped on its own");
	assert.deepEqual(viewerSize({ columns: 80, rows: 24 }), { width: 80, height: 24 }, "90% of 80x24 would be under the floor");
	assert.deepEqual(viewerSize({ columns: 60, rows: 20 }), { width: 80, height: 24 }, "below 80x24 it keeps 80x24 and is cut");

	assert.deepEqual(terminalSizeOf({ terminal: { columns: 150.7, rows: 50 } }), { columns: 150, rows: 50 });
	assert.deepEqual(terminalSizeOf({ terminal: { columns: Number.NaN, rows: 0 } }), { columns: 80, rows: 24 }, "an unreported size is 80x24");
	assert.deepEqual(terminalSizeOf({}), { columns: 80, rows: 24 });
});

test("pickResultOf maps back/undefined to undefined and keeps choices", () => {
	assert.equal(pickResultOf("back"), undefined);
	assert.equal(pickResultOf(undefined), undefined);
	assert.deepEqual(pickResultOf({ ref: { provider: "anthropic", id: "claude-haiku-4-5" }, thinking: "low" }), {
		ref: { provider: "anthropic", id: "claude-haiku-4-5" },
		thinking: "low",
	});
});

test("slotsOutOf maps slot picks to models/thinking/rounds", () => {
	const out = slotsOutOf({
		slots: [
			{ ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" },
			{ ref: { provider: "openai", id: "gpt-5" }, thinking: "medium" },
			{ ref: undefined, thinking: undefined },
		],
		rounds: 4,
	});
	assert.deepEqual(out.models, [
		{ provider: "anthropic", id: "claude-opus-4-5" },
		{ provider: "openai", id: "gpt-5" },
	]);
	assert.deepEqual(out.thinking, ["high", "medium"]);
	assert.equal(out.thinkingSelections["anthropic/claude-opus-4-5"], "high");
	assert.equal(out.rounds, 4);
	assert.equal(slotsOutOf(undefined), undefined);
});

test("conflict mapping converts chat values across the boundary", () => {
	const conflict = {
		id: "c1",
		label: "L",
		prompt: "P",
		options: [
			{ value: "migration", label: "Migration", description: "D", recommended: true },
			{ value: CHAT_VALUE, label: "Chat about this", description: "Ask", recommended: false },
		],
	};
	const dialog = toDialogConflicts([conflict])[0];
	assert.equal(dialog.options[0].value, "migration");
	assert.equal(dialog.options[0].recommended, true);
	assert.equal(dialog.options[1].value, "chat");
	assert.deepEqual(conflictAnswerOf({ conflictId: "c1", optionValue: "chat", kind: "chat", chatText: "why?" }), {
		optionValue: CHAT_VALUE,
		kind: "chat",
		chatText: "why?",
	});
	assert.deepEqual(conflictAnswerOf({ conflictId: "c1", optionValue: "migration", kind: "recommended" }), {
		optionValue: "migration",
		kind: "recommended",
	});
});

test("roster conversion round-trips complete rosters and drops incomplete ones", () => {
	const rosters = [
		{
			name: "balanced",
			proposers: [{ ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" }],
			synthesizer: { ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" },
			implementer: { ref: { provider: "anthropic", id: "claude-sonnet-4-5" }, thinking: "medium" },
			verifier: { ref: { provider: "openai", id: "gpt-5-mini" }, thinking: "low" },
		},
		{
			name: "half",
			proposers: [],
			synthesizer: { ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" },
			implementer: undefined,
			verifier: undefined,
		},
	];
	const dialog = toDialogRosters(rosters);
	assert.equal(dialog.length, 2);
	const roundTripped = fromDialogRosters(dialog);
	assert.equal(roundTripped.length, 1);
	assert.equal(roundTripped[0].name, "balanced");
	assert.equal(roundTripped[0].proposers.length, 1);
	assert.deepEqual(preflightDialogRosters(rosters).map((roster) => roster.name), ["balanced"], "the pre-flight offers complete rosters only");
});

test("settings draft conversion carries the agents' wording, the roster names and the classifier pin", () => {
	const agents = [{ menuLabel: "explore agent", title: "Explore agent — fast codebase recon", description: "Breadth, not depth." }];
	const state = {
		selections: [
			{ provider: "anthropic", id: "claude-haiku-4-5" },
			{ provider: "anthropic", id: "claude-opus-4-5" },
		],
		slotThinking: ["off", undefined],
		autoResolveConflicts: true,
		useSummaryName: false,
		maxConcurrentAgents: 4,
		maxVerificationRepairs: 2,
		minimalFanoutHeader: false,
		rosters: [{ name: "cheap", proposers: [], synthesizer: undefined, implementer: undefined, verifier: undefined }],
		decision: { enabled: true, provider: "auto", model: "auto", timeoutMs: 3000, circuitBreakerEnabled: true, circuitBreakerCooldownSeconds: 30, tierRosters: { COMPLEX: "cheap", MEDIUM: "ghost" } },
	};
	const draft = settingsDraftOf(state, agents);
	assert.deepEqual(draft.agents, [{ ...agents[0], model: { provider: "anthropic", id: "claude-haiku-4-5" }, thinking: "off" }]);
	assert.deepEqual(draft.cheap, { provider: "anthropic", id: "claude-opus-4-5" });
	assert.deepEqual(draft.rosters, [{ name: "cheap" }]);
	assert.equal(draft.decision.model, "", "auto is the empty pin in the dialog");
	assert.equal(draft.decision.tierRosters.COMPLEX, "cheap");

	const pinned = settingsDraftOf({ ...state, decision: { ...state.decision, provider: "openrouter", model: "typesafe/jev-1.13" } }, agents);
	assert.equal(pinned.decision.model, "openrouter/typesafe/jev-1.13", "a pin is provider/model");

	const restored = stateOfSettingsDraft({ ...pinned, maxConcurrentAgents: 2, decision: { ...pinned.decision, enabled: false } }, agents.length, state);
	assert.equal(restored.maxConcurrentAgents, 2);
	assert.deepEqual(restored.selections, [{ provider: "anthropic", id: "claude-haiku-4-5" }, { provider: "anthropic", id: "claude-opus-4-5" }]);
	assert.deepEqual(restored.slotThinking, ["off", undefined]);
	assert.equal(restored.decision.enabled, false);
	assert.equal(restored.decision.provider, "openrouter");
	assert.equal(restored.decision.model, "typesafe/jev-1.13");
	assert.equal(restored.decision.timeoutMs, 3000, "what the dialog does not edit comes from the previous state");
	assert.deepEqual(restored.decision.tierRosters, { COMPLEX: "cheap" }, "a tier mapped to a roster that no longer exists is dropped");
	assert.deepEqual(stateOfSettingsDraft({ ...draft, decision: { ...draft.decision, model: "" } }, agents.length, state).decision.provider, "auto", "an empty pin is auto again");
});

test("moaPickOf maps the pre-flight result including thinking selections", () => {
	const pick = moaPickOf({
		mode: "moa",
		slots: [
			{ ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" },
			{ ref: { provider: "openai", id: "gpt-5" }, thinking: "high" },
			{ ref: undefined, thinking: undefined },
			{ ref: undefined, thinking: undefined },
			{ ref: undefined, thinking: undefined },
			{ ref: { provider: "anthropic", id: "claude-opus-4-5" }, thinking: "high" },
			{ ref: { provider: "anthropic", id: "claude-sonnet-4-5" }, thinking: "medium" },
			{ ref: { provider: "openai", id: "gpt-5-mini" }, thinking: "low" },
		],
	});
	assert.equal(pick.mode, "moa");
	assert.equal(pick.proposers.length, 2);
	assert.equal(pick.synthesizer.id, "claude-opus-4-5");
	assert.equal(pick.verifier.id, "gpt-5-mini");
	assert.equal(pick.thinkingSelections["openai/gpt-5-mini"], "low");
	assert.equal(moaPickOf({ mode: "single" }).mode, "single");
	assert.equal(moaPickOf(undefined), undefined);
});

test("plan review props carry a MoA plan's proposals and verdicts, or another text's wording", () => {
	const ref = { provider: "anthropic", id: "claude-opus-4-5" };
	const moa = planReviewDialogProps("# Plan", {
		proposers: [ref],
		synthesizer: ref,
		proposerPlans: [{ proposerIndex: 2, model: ref, markdown: "## P3" }],
		verdictsMarkdown: "## Verdicts",
	}, "my-plan", true);
	assert.equal("width" in moa || "height" in moa, false, "the size comes from the terminal the review opens in");
	assert.equal(moa.synthesized, "# Plan");
	assert.deepEqual(moa.synthesizer, ref);
	assert.deepEqual(moa.proposerPlans, [{ index: 2, model: ref, markdown: "## P3" }], "proposals keep their proposer slot");
	assert.equal(moa.verdicts, "## Verdicts");
	assert.equal(moa.planName, "my-plan");
	assert.equal(moa.allowChat, true);

	const brief = planReviewDialogProps("# Brief", undefined, undefined, false, { title: "Planning Brief", approve: "Approve & save" });
	assert.equal(brief.synthesizer, undefined);
	assert.deepEqual(brief.proposers, []);
	assert.equal(brief.proposerPlans, undefined);
	assert.equal(brief.verdicts, undefined, "no sample verdicts stand in for a real review");
	assert.deepEqual(brief.labels, { title: "Planning Brief", approve: "Approve & save" });

	assert.equal(reviewDecisionOf("approve"), "approve");
	assert.equal(reviewDecisionOf({ chat: "" }), "chat");
});

test("cancelDialogAgents maps the live run's rows", () => {
	const session = {
		title: "run",
		run: { agents: [{ label: "a", state: "running" }, { label: "b", state: "cancelling" }, { label: "c", state: "error" }] },
		overlayOpen: false,
		getExtras: (index) => (index === 0 ? { activity: "read x", loopCount: 2, contextTokens: 10, contextWindow: 100 } : undefined),
	};
	assert.deepEqual(cancelDialogAgents(session), [
		{ label: "a", state: "working", activity: "read x", loopCount: 2, ctx: 10, ctxWindow: 100 },
		{ label: "b", state: "working", loopCount: 0 },
		{ label: "c", state: "error", loopCount: 0 },
	]);
});

test("openPromptEditorDialog falls back outside TUI mode", async () => {
	const ctx = { mode: "headless", ui: { notify: () => {} } };
	assert.equal(await openPromptEditorDialog(ctx, "Title", "prefill"), undefined);
});
