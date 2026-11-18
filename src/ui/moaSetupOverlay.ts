/**
 * `/mf-plan-settings`: the generated MoA Fusion Settings dialog over the
 * planning-subagent and cheap/fast model defaults, the plan options, the named
 * MoA agent rosters and the decision classifier, without entering plan mode.
 *
 * Two kinds of slot are configured here. Planning-subagent slots persist into
 * the frontmatter of the installed agent files; MoA fan-out roles live in named
 * rosters, whose completed edits the roster manager persists immediately. The
 * dialog closes around the roster manager and reopens with the draft preserved,
 * so one settings visit can edit slots, rosters and the classifier. The
 * classifier row offers every Jev model with credentials and what `auto`
 * resolves to; the tier rows map each classifier tier to one of the rosters.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { availableClassifiers, modelName, selectJevModel } from "@underactive/pi-topping-primitives/classifier";
import { getModelCatalogue } from "@underactive/pi-topping-primitives/models";
import { CONFIGURABLE_AGENTS, readAgentDefault, writeAgentDefault } from "../agents/defaults.ts";
import {
	defaultThinkingForModel,
	loadMoaConfig,
	moaSaveFailureMessage,
	updateMoaConfig,
	type MoaConfig,
} from "../config/settings.ts";
import { decisionRegistry } from "../decision/classify.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import type { ClassifierChoices } from "./generated/moa/settings.ts";
import { openMoaSettingsDialog, toDialogModels, type SettingsAgentMeta, type SettingsDialogState } from "./moa-dialogs.ts";
import { getAvailableModelRefs, moaDefaultLevelFor } from "./moaModelPicker.ts";

const AGENT_SLOT_COUNT = CONFIGURABLE_AGENTS.length;

/** The planning subagents' rows: the label, the picker title and the guidance under it. */
export const SETTINGS_AGENTS: readonly SettingsAgentMeta[] = CONFIGURABLE_AGENTS.map((agent) => ({
	menuLabel: agent.menuLabel,
	title: agent.title,
	description: agent.description,
}));

/** Match a frontmatter model value, which may be a bare id rather than `provider/id`. */
function resolveModelRef(raw: string | undefined, available: ModelRef[]): ModelRef | undefined {
	if (!raw) return undefined;
	return available.find((ref) => modelRefLabel(ref) === raw) ?? available.find((ref) => ref.id === raw);
}

/** What the classifier-model row can show: every credentialed classifier and the one `auto` resolves to. */
export function classifierChoices(ctx: ExtensionContext): ClassifierChoices {
	// A pi without classifier models (or a model-only registry stub) simply has
	// no classifiers to offer; the row then reads "no Jev model has credentials".
	const registry = decisionRegistry(ctx.modelRegistry);
	const auto = registry ? selectJevModel(registry) : undefined;
	return {
		available: registry ? availableClassifiers(registry).map(modelName) : [],
		...(auto ? { auto: modelName(auto) } : {}),
	};
}

/** Show the interactive MoA defaults setup dialog and persist selections on save. */
export async function showMoaSetup(
	ctx: ExtensionContext,
	currentThinking: ThinkingLevel,
	options: { firstRun?: boolean } = {},
): Promise<boolean> {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		ctx.ui.notify("MoA Fusion Settings requires interactive mode.", "warning");
		return false;
	}

	const available = getAvailableModelRefs(ctx);
	if (available.length === 0) {
		ctx.ui.notify("No callable models are available for MoA Fusion Settings.", "warning");
		return false;
	}

	const saved = loadMoaConfig();
	const currentModelRef: ModelRef = ctx.model
		? { provider: ctx.model.provider, id: ctx.model.id }
		: available[0]!;

	// Agent slots read their current value from the installed agent files, which
	// stay authoritative even if someone hand-edits them.
	const agentDefaults = CONFIGURABLE_AGENTS.map((agent) => readAgentDefault(agent.name));
	const state: SettingsDialogState = {
		selections: [...agentDefaults.map((entry) => resolveModelRef(entry.model, available)), saved.cheap ?? currentModelRef],
		slotThinking: [...agentDefaults.map((entry) => entry.thinking), undefined],
		autoResolveConflicts: saved.autoResolveConflicts,
		useSummaryName: saved.useSummaryName,
		maxConcurrentAgents: saved.maxConcurrentAgents,
		maxVerificationRepairs: saved.maxVerificationRepairs,
		minimalFanoutHeader: saved.minimalFanoutHeader,
		rosters: [...saved.rosters],
		decision: { ...saved.decision, tierRosters: { ...saved.decision.tierRosters } },
	};

	// Seed the shared thinking map so an agent's frontmatter level is preselected
	// the first time its picker opens, not just shown on the overview row.
	const seeded: MoaConfig = { ...saved, thinkingOverrides: { ...saved.thinkingOverrides } };
	for (const [index, entry] of agentDefaults.entries()) {
		const ref = state.selections[index];
		if (ref && entry.thinking) seeded.thinkingOverrides[modelRefLabel(ref)] = entry.thinking;
	}

	const title = options.firstRun
		? "MoA Fusion Settings — set up agents and rosters before planning"
		: "MoA Fusion Settings — configure agents and rosters";
	const result = await openMoaSettingsDialog(ctx, toDialogModels(ctx, available), state, SETTINGS_AGENTS, classifierChoices(ctx), {
		title,
		// A completed roster save or a confirmed delete is written at once, whatever the
		// settings dialog does afterwards.
		onRostersChanged: (rosters) => {
			const persisted = updateMoaConfig((current) => ({ ...current, rosters }));
			if (!persisted.ok) ctx.ui.notify(moaSaveFailureMessage(persisted), "warning");
		},
		defaultLevelFor: moaDefaultLevelFor(seeded, currentThinking),
	});
	if (!result) return false;
	return saveSetupDraft(ctx, result, seeded, currentThinking);
}

/** Persist a saved settings draft: agent frontmatter, then the MoA config. */
function saveSetupDraft(
	ctx: ExtensionContext,
	draft: SettingsDialogState,
	seeded: MoaConfig,
	currentThinking: ThinkingLevel,
): boolean {
	const unwritable: string[] = [];
	for (const [index, agent] of CONFIGURABLE_AGENTS.entries()) {
		const ref = draft.selections[index];
		if (!ref) continue;
		const thinking = draft.slotThinking[index]
			?? defaultThinkingForModel(
				modelRefLabel(ref),
				seeded,
				currentThinking,
				getModelCatalogue(ctx.modelRegistry).thinkingLevelsFor(ref),
			);
		if (!writeAgentDefault(agent.name, modelRefLabel(ref), thinking)) unwritable.push(agent.name);
	}
	if (unwritable.length > 0) {
		ctx.ui.notify(`Could not update agent frontmatter for: ${unwritable.join(", ")}.`, "warning");
	}

	// The per-role fan-out keys (proposers/synthesizer/implementer/verifier) are
	// intentionally left untouched: they remain load-bearing for resume,
	// verifier fallback, and picker seeding, and are only written by a run's
	// own confirmations.
	const persisted = updateMoaConfig((current) => ({
		...current,
		mode: "moa",
		agentDefaultsConfigured: true,
		autoResolveConflicts: draft.autoResolveConflicts,
		useSummaryName: draft.useSummaryName,
		maxConcurrentAgents: draft.maxConcurrentAgents,
		maxVerificationRepairs: draft.maxVerificationRepairs,
		minimalFanoutHeader: draft.minimalFanoutHeader,
		cheap: draft.selections[AGENT_SLOT_COUNT],
		rosters: draft.rosters,
		decision: draft.decision,
	}));
	if (!persisted.ok) {
		ctx.ui.notify(moaSaveFailureMessage(persisted), "warning");
		return false;
	}
	return true;
}
