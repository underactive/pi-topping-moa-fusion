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
	conflictAnswerOf,
	fromDialogRosters,
	moaPickOf,
	openPromptEditorDialog,
	pickResultOf,
	settingsDraftOf,
	slotsOutOf,
	stateOfSettingsDraft,
	toDialogConflicts,
	toDialogRosters,
} from "../src/ui/moa-dialogs.ts";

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
});

test("settings draft conversion keeps state and persists rosters", () => {
	const state = {
		selections: [
			{ provider: "anthropic", id: "claude-opus-4-5" },
			{ provider: "anthropic", id: "claude-sonnet-4-5" },
			{ provider: "anthropic", id: "claude-haiku-4-5" },
		],
		slotThinking: ["high", "medium", undefined],
		autoResolveConflicts: true,
		useSummaryName: false,
		maxConcurrentAgents: 4,
		maxVerificationRepairs: 2,
		minimalFanoutHeader: false,
		rosters: [],
		decision: { enabled: true, model: "auto", tierRosters: { COMPLEX: "balanced" } },
	};
	const draft = settingsDraftOf(state, 2);
	assert.equal(draft.agents.length, 2);
	assert.deepEqual(draft.agents[0].model, { provider: "anthropic", id: "claude-opus-4-5" });
	assert.equal(draft.agents[0].thinking, "high");
	assert.deepEqual(draft.cheap, { provider: "anthropic", id: "claude-haiku-4-5" });
	assert.equal(draft.decision.tierRosters.COMPLEX, "balanced");
	const restored = stateOfSettingsDraft(draft, 2, state);
	assert.equal(restored.decision.model, "auto");
	assert.equal(restored.maxConcurrentAgents, 4);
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

test("openPromptEditorDialog falls back outside TUI mode", async () => {
	const ctx = { mode: "headless", ui: { notify: () => {} } };
	assert.equal(await openPromptEditorDialog(ctx, "Title", "prefill"), undefined);
});
