/**
 * Persistent MoA model setup overlay.
 *
 * Lets users configure the planning-subagent and cheap/fast model defaults,
 * the plan options, and the named MoA agent rosters without entering plan
 * mode. The overview and filtered slot picker share one component so Escape
 * returns from a slot to the overview before it can cancel the overlay.
 *
 * Two kinds of slot are configured here. Planning-subagent slots persist into
 * the frontmatter of the installed agent files; MoA fan-out roles are no
 * longer set per role here — they live in named rosters whose completed edits
 * are persisted immediately by the roster manager.
 *
 * The decision classifier section is staged the same way as rosters: the
 * classifier-model row closes the overlay around the shared classifier picker
 * (the primitives `ClassifierPickerComponent` routesense's settings use) and
 * reopens it with the draft preserved; the tier rows map each classifier tier
 * to one of the draft's rosters.
 */

import { getSelectListTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI } from "@earendil-works/pi-tui";
import {
	AUTO_CLASSIFIER,
	availableClassifiers,
	ClassifierPickerComponent,
	classifierPickerOptions,
	modelName,
	selectJevModel,
	type JevModel,
} from "@underactive/pi-topping-primitives/classifier";
import {
	decisionClassifierSelection,
	decisionClassifierValue,
	defaultThinkingForModel,
	loadMoaConfig,
	MAX_CONCURRENT_AGENTS,
	MAX_VERIFICATION_REPAIRS_LIMIT,
	MIN_CONCURRENT_AGENTS,
	MIN_VERIFICATION_REPAIRS,
	moaSaveFailureMessage,
	updateMoaConfig,
	type DecisionConfig,
	type MoaConfig,
} from "../config/settings.ts";
import type { PlanRoster } from "../config/rosters.ts";
import { decisionRegistry } from "../decision/classify.ts";
import { TIERS, type Tier } from "../decision/tiers.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";
import { CONFIGURABLE_AGENTS, readAgentDefault, writeAgentDefault } from "../agents/defaults.ts";
import { getAvailableModelRefs } from "./moaModelPicker.ts";
import { canProbeSize, dialogFits, MOA_SETTINGS_DIALOG_SIZE, readTerminalSize } from "./dialog-fit.ts";
import { openMoaSettingsDialog, toDialogModels, type SettingsDialogState } from "./moa-dialogs.ts";
import { showRosterManager } from "./rosterEditor.ts";
import { createMoaModelPicker, type TwoPaneModelThinking } from "./twoPaneModelThinking.ts";
import { getModelCatalogue } from "@underactive/pi-topping-primitives/models";
import {
	MenuComponent,
	PLAN_OVERLAY_OPTIONS,
	renderMenuBottomBorder,
	renderMenuContentRow,
	renderMenuSeparator,
	renderMenuTopBorder,
	type MenuItem,
} from "./menu.ts";
import { ratioViewport, wrapWords } from "./chrome.ts";

const AGENT_SLOT_COUNT = CONFIGURABLE_AGENTS.length;
/** The tier-roster choice that leaves a tier unmapped. */
const NO_TIER_ROSTER = "(none)";

interface SetupSlot {
	/** Row label in the overview menu. */
	menuLabel: string;
	/** Title bar of the slot's picker. */
	title: string;
	/** Guidance on what kind of model suits this role, shown under the picker title. */
	description: string;
	/** Whether the overview row appends the selected thinking level. */
	showThinkingValue: boolean;
}

const SLOTS: readonly SetupSlot[] = [
	...CONFIGURABLE_AGENTS.map((agent): SetupSlot => ({
		menuLabel: agent.menuLabel,
		title: agent.title,
		description: agent.description,
		showThinkingValue: true,
	})),
	{
		menuLabel: "cheap/fast agent",
		title: "Cheap / fast agent — plan-file naming",
		description: "Only summarizes a plan prompt into a short file name. Always called with thinking off and falls back safely if it cannot respond, so pick the cheapest model available.",
		showThinkingValue: false,
	},
];

/** Working state carried across the staged settings ↔ roster-manager round trip. */
interface SetupDraft {
	selections: (ModelRef | undefined)[];
	slotThinking: (ThinkingLevel | undefined)[];
	thinkingOverrides: Record<string, ThinkingLevel>;
	autoResolveConflicts: boolean;
	useSummaryName: boolean;
	maxConcurrentAgents: number;
	maxVerificationRepairs: number;
	minimalFanoutHeader: boolean;
	rosters: PlanRoster[];
	decision: DecisionConfig;
}

type SetupResult =
	| { action: "save"; draft: SetupDraft }
	| { action: "rosters"; draft: SetupDraft }
	| { action: "classifier"; draft: SetupDraft }
	| undefined;
type View = "overview" | "slot";

/** What the classifier-model row can show: every credentialed classifier and the one `auto` resolves to. */
interface ClassifierCatalogue {
	available: readonly JevModel[];
	auto: JevModel | undefined;
}

class MoaSetupComponent implements Component {
	private view: View = "overview";
	private selectedSlot = 0;
	private readonly twoPane: TwoPaneModelThinking;
	private readonly menu: MenuComponent;
	private autoResolveConflicts: boolean;
	private useSummaryName: boolean;
	private maxConcurrentAgents: number;
	private maxVerificationRepairs: number;
	private minimalFanoutHeader: boolean;
	private decision: DecisionConfig;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		availableRefs: ModelRef[],
		private readonly config: MoaConfig,
		private readonly currentThinking: ThinkingLevel,
		private readonly ctx: ExtensionContext,
		private readonly draft: SetupDraft,
		private readonly classifiers: ClassifierCatalogue,
		title: string,
		private readonly done: (result: SetupResult) => void,
	) {
		this.twoPane = createMoaModelPicker(tui, theme, availableRefs, config, currentThinking, ctx);
		this.autoResolveConflicts = draft.autoResolveConflicts;
		this.useSummaryName = draft.useSummaryName;
		this.maxConcurrentAgents = draft.maxConcurrentAgents;
		this.maxVerificationRepairs = draft.maxVerificationRepairs;
		this.minimalFanoutHeader = draft.minimalFanoutHeader;
		this.decision = { ...draft.decision, tierRosters: { ...draft.decision.tierRosters } };
		const slotItem = (slotIndex: number): MenuItem => ({
			id: `role-${slotIndex}`,
			label: SLOTS[slotIndex]!.menuLabel,
			displayValue: this.roleDisplayValue(slotIndex),
			onSelect: () => this.openSlot(slotIndex),
		});
		this.menu = new MenuComponent({
			title,
			fullWidth: true,
			sections: [
				{ title: "planning subagents", items: SLOTS.slice(0, AGENT_SLOT_COUNT).map((_unused, index) => slotItem(index)) },
				{ title: "model roles", items: SLOTS.slice(AGENT_SLOT_COUNT).map((_unused, index) => slotItem(AGENT_SLOT_COUNT + index)) },
				{
					title: "rosters",
					items: [{
						id: "agent-rosters",
						label: "agent rosters",
						displayValue: `${this.draft.rosters.length} configured`,
						description: "Reusable model + thinking assignments for every MoA role. Load one from the picker's Load Roster row.",
						onSelect: () => this.done({ action: "rosters", draft: this.draftOut() }),
					}],
				},
				{ title: "options", items: [
					{ id: "auto-resolve", label: "auto resolve conflicts", value: this.autoResolveConflicts, onChange: (value: boolean) => { this.autoResolveConflicts = value; } },
					{ id: "use-summary-name", label: "summarize plan names", value: this.useSummaryName, onChange: (value: boolean) => { this.useSummaryName = value; } },
					{
						id: "max-concurrent-agents",
						label: "max concurrent agents",
						values: Array.from(
							{ length: MAX_CONCURRENT_AGENTS - MIN_CONCURRENT_AGENTS + 1 },
							(_unused, index) => String(MIN_CONCURRENT_AGENTS + index),
						),
						valueIndex: this.maxConcurrentAgents - MIN_CONCURRENT_AGENTS,
						description: "Child agents running at once in MoA, opinion, debate and plan subagent fan-outs. Keep at 1 for local agents.",
						onChange: (valueIndex: number) => { this.maxConcurrentAgents = MIN_CONCURRENT_AGENTS + valueIndex; },
					},
					{
						id: "max-verification-repairs",
						label: "max verification repairs",
						values: Array.from(
							{ length: MAX_VERIFICATION_REPAIRS_LIMIT - MIN_VERIFICATION_REPAIRS + 1 },
							(_unused, index) => String(MIN_VERIFICATION_REPAIRS + index),
						),
						valueIndex: this.maxVerificationRepairs - MIN_VERIFICATION_REPAIRS,
						description: "Verifier-driven repair rounds after implementation (0 disables automatic repairs).",
						onChange: (valueIndex: number) => { this.maxVerificationRepairs = MIN_VERIFICATION_REPAIRS + valueIndex; },
					},
					{
						id: "minimal-fanout-header",
						label: "minimal fan-out header",
						value: this.minimalFanoutHeader,
						description: "Hide the phase band and shimmer the active phase heading instead. Applies to the next run.",
						onChange: (value: boolean) => { this.minimalFanoutHeader = value; },
					},
				] },
				{ title: "decision classifier", items: [
					{
						id: "decision-enabled",
						label: "decision classifier",
						value: this.decision.enabled,
						description: "A Jev classifier rates each plan request to pre-fill the pre-flight with the roster mapped to its tier, and sorts synthesizer conflicts into decisions for you and details that take the recommendation.",
						onChange: (value: boolean) => { this.decision = { ...this.decision, enabled: value }; },
					},
					{
						id: "decision-model",
						label: "classifier model",
						displayValue: this.classifierDisplayValue(),
						description: "auto uses the first Jev model with credentials; pick one to pin it.",
						onSelect: () => this.done({ action: "classifier", draft: this.draftOut() }),
					},
					...TIERS.map((tier) => this.tierRosterItem(tier)),
				] },
			],
			buttons: [
				{ id: "save", label: "Save and Close", primary: true, onSelect: () => this.saveAndClose() },
				{ id: "cancel", label: "Cancel", onSelect: () => this.done(undefined) },
			],
		}, theme, () => {
			this.done(undefined);
		}, tui);
	}

	private openSlot(slotIndex: number): void {
		this.view = "slot";
		this.selectedSlot = slotIndex;
		const selectedRef = this.draft.selections[slotIndex];
		this.twoPane.reset(selectedRef, this.draft.slotThinking[slotIndex]);
		this.tui.requestRender();
	}

	private closeSlot(): void {
		this.view = "overview";
		this.tui.requestRender();
	}

	private roleDisplayValue(slotIndex: number): string | undefined {
		const selected = this.draft.selections[slotIndex];
		if (!selected) return undefined;
		if (!SLOTS[slotIndex]!.showThinkingValue) return modelRefLabel(selected);
		return `${modelRefLabel(selected)} (thinking: ${this.thinkingForSlot(slotIndex, selected)})`;
	}

	/** The classifier-model row's value: what `auto` resolves to, or the pin and whether it is still available. */
	private classifierDisplayValue(): string {
		const value = decisionClassifierValue(this.decision);
		if (value === AUTO_CLASSIFIER) {
			return this.classifiers.auto
				? `auto (${modelName(this.classifiers.auto)})`
				: "auto (no Jev model has credentials)";
		}
		return this.classifiers.available.some((model) => modelName(model) === value) ? value : `${value} (unavailable)`;
	}

	/** One ←/→ row per tier over the draft's roster names; `(none)` leaves the tier unmapped. */
	private tierRosterItem(tier: Tier): MenuItem {
		const names = this.draft.rosters.map((roster) => roster.name);
		const mapped = this.decision.tierRosters[tier]?.toLowerCase();
		const index = mapped ? names.findIndex((name) => name.toLowerCase() === mapped) : -1;
		return {
			id: `decision-roster-${tier}`,
			label: `${tier.toLowerCase()} roster`,
			values: [NO_TIER_ROSTER, ...names],
			valueIndex: index >= 0 ? index + 1 : 0,
			onChange: (valueIndex: number) => {
				const tierRosters = { ...this.decision.tierRosters };
				if (valueIndex === 0) delete tierRosters[tier];
				else tierRosters[tier] = names[valueIndex - 1]!;
				this.decision = { ...this.decision, tierRosters };
			},
		};
	}

	/** The decision block as the rows show it: a mapping to a roster that no longer exists is dropped. */
	private decisionOut(): DecisionConfig {
		const names = new Set(this.draft.rosters.map((roster) => roster.name.toLowerCase()));
		const tierRosters: Partial<Record<Tier, string>> = {};
		for (const tier of TIERS) {
			const name = this.decision.tierRosters[tier];
			if (name && names.has(name.toLowerCase())) tierRosters[tier] = name;
		}
		return { ...this.decision, tierRosters };
	}

	private draftOut(): SetupDraft {
		return {
			selections: [...this.draft.selections],
			slotThinking: [...this.draft.slotThinking],
			thinkingOverrides: { ...this.draft.thinkingOverrides },
			autoResolveConflicts: this.autoResolveConflicts,
			useSummaryName: this.useSummaryName,
			maxConcurrentAgents: this.maxConcurrentAgents,
			maxVerificationRepairs: this.maxVerificationRepairs,
			minimalFanoutHeader: this.minimalFanoutHeader,
			rosters: [...this.draft.rosters],
			decision: this.decisionOut(),
		};
	}

	private saveAndClose(): void {
		this.done({ action: "save", draft: this.draftOut() });
	}

	private thinkingForSlot(slotIndex: number, ref: ModelRef): ThinkingLevel {
		return this.draft.slotThinking[slotIndex]
			?? defaultThinkingForModel(
				modelRefLabel(ref),
				this.config,
				this.currentThinking,
				getModelCatalogue(this.ctx.modelRegistry).thinkingLevelsFor(ref),
			);
	}

	private confirmSlot(): void {
		const selection = this.twoPane.getSelected();
		this.draft.selections[this.selectedSlot] = selection.ref;
		this.draft.slotThinking[this.selectedSlot] = selection.thinking;
		this.draft.thinkingOverrides[modelRefLabel(selection.ref)] = selection.thinking;
		// `config` is this invocation's own copy, so recording the choice here is
		// what makes the level stick when the same slot is reopened before saving.
		this.config.thinkingOverrides[modelRefLabel(selection.ref)] = selection.thinking;
		this.menu.setItemValue(`role-${this.selectedSlot}`, this.roleDisplayValue(this.selectedSlot));
		this.closeSlot();
	}

	private handleSlotInput(data: string): void {
		const action = this.twoPane.handleInput(data);
		if (action === "confirm") this.confirmSlot();
		else if (action === "back") this.closeSlot();
	}

	handleInput(data: string): void {
		if (this.view === "overview") this.menu.handleInput(data);
		else this.handleSlotInput(data);
	}

	render(width: number): string[] {
		const viewport = ratioViewport(process.stdout.rows, {
			fallbackRows: 24,
			ratio: 0.7,
			minimum: 6,
		});
		if (this.view === "overview") {
			this.menu.setViewport(viewport);
			return this.menu.render(width);
		}

		const th = this.theme;
		const innerWidth = Math.max(20, width - 2);
		const bodyWidth = Math.max(10, innerWidth - 2);
		const slot = SLOTS[this.selectedSlot]!;
		const descriptionLines = wrapWords(slot.description, bodyWidth).slice(0, viewport >= 16 ? 2 : 1);
		const hint = "type filters models • ↑↓ navigate pane • tab panes/buttons • ←→ switch/select • enter select • esc back";
		const { actionRow, hintRows } = this.twoPane.renderFooter(bodyWidth, hint);
		this.twoPane.setMaxVisibleRows(Math.max(1, viewport - 7 - descriptionLines.length - (hintRows.length - 1)));
		const pickerLines = this.twoPane.render(bodyWidth);
		const top = renderMenuTopBorder(th, innerWidth, slot.title);
		const bottom = renderMenuBottomBorder(th, innerWidth);
		const framedPicker = pickerLines.map((line) => renderMenuContentRow(th, innerWidth, ` ${line}`));
		const lines = [
			top,
			...descriptionLines.map((line) => renderMenuContentRow(th, innerWidth, th.fg("muted", ` ${line}`))),
			renderMenuSeparator(th, innerWidth),
			...framedPicker,
			renderMenuSeparator(th, innerWidth),
			renderMenuContentRow(th, innerWidth, actionRow),
			renderMenuSeparator(th, innerWidth),
			...hintRows.map((line) => renderMenuContentRow(th, innerWidth, line)),
			bottom,
		];
		if (lines.length <= viewport) return lines;
		return [
			top,
			...framedPicker.slice(0, Math.max(1, viewport - 3)),
			renderMenuContentRow(th, innerWidth, actionRow),
			bottom,
		].slice(0, viewport);
	}

	invalidate(): void {
		this.menu.invalidate();
		this.twoPane.invalidate();
	}

	dispose(): void {
		this.menu.dispose();
	}
}

/** Match a frontmatter model value, which may be a bare id rather than `provider/id`. */
function resolveModelRef(raw: string | undefined, available: ModelRef[]): ModelRef | undefined {
	if (!raw) return undefined;
	return available.find((ref) => modelRefLabel(ref) === raw) ?? available.find((ref) => ref.id === raw);
}

/** Show the interactive MoA defaults setup overlay and persist selections on save. */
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

	// A pi without classifier models (or a model-only registry stub) simply has
	// no classifiers to offer; the row then reads "no Jev model has credentials".
	const registry = decisionRegistry(ctx.modelRegistry);
	const classifiers: ClassifierCatalogue = {
		available: registry ? availableClassifiers(registry) : [],
		auto: registry ? selectJevModel(registry) : undefined,
	};

	// Agent slots read their current value from the installed agent files, which
	// stay authoritative even if someone hand-edits them.
	const agentDefaults = CONFIGURABLE_AGENTS.map((agent) => readAgentDefault(agent.name));
	const draft: SetupDraft = {
		selections: [...agentDefaults.map((entry) => resolveModelRef(entry.model, available)), saved.cheap ?? currentModelRef],
		slotThinking: [...agentDefaults.map((entry) => entry.thinking), undefined],
		thinkingOverrides: {},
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
		const ref = draft.selections[index];
		if (ref && entry.thinking) seeded.thinkingOverrides[modelRefLabel(ref)] = entry.thinking;
	}

	const title = options.firstRun
		? "MoA Fusion Settings — set up agents and rosters before planning"
		: "MoA Fusion Settings — configure agents and rosters";

	if (ctx.mode === "tui" && canProbeSize(ctx) && dialogFits(await readTerminalSize(ctx), MOA_SETTINGS_DIALOG_SIZE)) {
		const state: SettingsDialogState = {
			selections: draft.selections,
			slotThinking: draft.slotThinking,
			autoResolveConflicts: draft.autoResolveConflicts,
			useSummaryName: draft.useSummaryName,
			maxConcurrentAgents: draft.maxConcurrentAgents,
			maxVerificationRepairs: draft.maxVerificationRepairs,
			minimalFanoutHeader: draft.minimalFanoutHeader,
			rosters: draft.rosters,
			decision: draft.decision,
		};
		const result = await openMoaSettingsDialog(ctx, toDialogModels(ctx, available), state, title);
		if (result) {
			const finalDraft: SetupDraft = {
				selections: result.selections,
				slotThinking: result.slotThinking,
				thinkingOverrides: {},
				autoResolveConflicts: result.autoResolveConflicts,
				useSummaryName: result.useSummaryName,
				maxConcurrentAgents: result.maxConcurrentAgents,
				maxVerificationRepairs: result.maxVerificationRepairs,
				minimalFanoutHeader: result.minimalFanoutHeader,
				rosters: result.rosters,
				decision: result.decision,
			};
			return saveSetupDraft(ctx, finalDraft, seeded, currentThinking);
		}
		return false;
	}

	// The slot arrays are shared with the component and mutated in place; the
	// scalar options travel back through the result's draft.
	const absorbOptions = (next: SetupDraft): void => {
		draft.autoResolveConflicts = next.autoResolveConflicts;
		draft.useSummaryName = next.useSummaryName;
		draft.maxConcurrentAgents = next.maxConcurrentAgents;
		draft.maxVerificationRepairs = next.maxVerificationRepairs;
		draft.minimalFanoutHeader = next.minimalFanoutHeader;
		draft.decision = next.decision;
	};

	// Staged loop: the overlay closes around the roster manager or the classifier
	// picker and reopens with the draft preserved, so one settings visit can edit
	// slots, rosters and the classifier.
	let result: SetupResult;
	for (;;) {
		result = await ctx.ui.custom<SetupResult>(
			(tui, theme, _keybindings, done) =>
				new MoaSetupComponent(tui, theme, available, seeded, currentThinking, ctx, draft, classifiers, title, done),
			PLAN_OVERLAY_OPTIONS,
		);
		if (result === undefined) return false;
		if (result.action === "classifier") {
			absorbOptions(result.draft);
			const selected = decisionClassifierValue(draft.decision);
			// The shared classifier picker, mounted here rather than through
			// `showClassifierPicker` because that entry wants a command context and
			// the first-run gate reaches this overlay with a plain extension context;
			// the component and geometry are the same ones routesense's settings use.
			const picked = await ctx.ui.custom<string | undefined>(
				(tui, theme, keybindings, done) => new ClassifierPickerComponent(
					tui,
					theme,
					getSelectListTheme(),
					{
						title: "Decision classifier — pick the Jev model",
						options: classifierPickerOptions(classifiers.available, classifiers.auto && modelName(classifiers.auto), selected),
						selected,
					},
					done,
					keybindings,
				),
				PLAN_OVERLAY_OPTIONS,
			);
			if (picked !== undefined) draft.decision = { ...draft.decision, ...decisionClassifierSelection(picked) };
			continue;
		}
		if (result.action === "rosters") {
			absorbOptions(result.draft);
			draft.rosters = await showRosterManager(ctx, draft.rosters, {
				currentThinking,
				onChange: (rosters) => {
					const persisted = updateMoaConfig((current) => ({ ...current, rosters }));
					if (!persisted.ok) ctx.ui.notify(moaSaveFailureMessage(persisted), "warning");
				},
			});
			continue;
		}
		break;
	}
	const finalDraft = result.draft;
	return saveSetupDraft(ctx, finalDraft, seeded, currentThinking);
}

/** Persist a completed settings draft (agent frontmatter + MoA config). */
function saveSetupDraft(
	ctx: ExtensionContext,
	finalDraft: SetupDraft,
	seeded: MoaConfig,
	currentThinking: ThinkingLevel,
): boolean {
	const unwritable: string[] = [];
	for (const [index, agent] of CONFIGURABLE_AGENTS.entries()) {
		const ref = finalDraft.selections[index];
		if (!ref) continue;
		const thinking = finalDraft.slotThinking[index]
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
		autoResolveConflicts: finalDraft.autoResolveConflicts,
		useSummaryName: finalDraft.useSummaryName,
		maxConcurrentAgents: finalDraft.maxConcurrentAgents,
		maxVerificationRepairs: finalDraft.maxVerificationRepairs,
		minimalFanoutHeader: finalDraft.minimalFanoutHeader,
		cheap: finalDraft.selections[AGENT_SLOT_COUNT],
		rosters: finalDraft.rosters,
		decision: finalDraft.decision,
		thinkingOverrides: { ...current.thinkingOverrides, ...finalDraft.thinkingOverrides },
	}));
	if (!persisted.ok) {
		ctx.ui.notify(moaSaveFailureMessage(persisted), "warning");
		return false;
	}
	return true;
}
