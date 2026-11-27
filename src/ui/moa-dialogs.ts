/**
 * Adapters between the extension's call sites and the generated `/moa/*` dialogs
 * (converted from `../pi-topping-mockups`).
 *
 * Hand-written. Each `open*` function builds a generated dialog's props from the extension's
 * state and maps the result back into the shape the call sites consume. The dialogs lay
 * themselves out in the terminal they are given, down to 80x24, so there is no size check and
 * no other overlay: `DIALOG_WIDTH` and `DIALOG_HEIGHT` are each dialog's full size, except the
 * markdown viewers', which take a share of the terminal they open in (`viewerSize`), and pi
 * narrows the overlay on a narrower terminal. Every dialog follows pi's keybindings for its kind
 * (`./dialogKeys.ts`). The prop builders and result mappers are exported on their own so tests
 * can check them without a terminal.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey, type OverlayOptions, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { AUTO_CLASSIFIER } from "@underactive/pi-topping-primitives/classifier";
import { getModelCatalogue } from "@underactive/pi-topping-primitives/models";
import { mountOpenTui, showOpenTuiDialog, type OpenTuiDialogOptions } from "@underactive/pi-topping-opentui/host";
import { resolveTheme } from "@underactive/pi-topping-opentui/theme";
import { createElement, useEffect, useState, type ReactNode } from "react";
import type { PlanRoster } from "../config/rosters.ts";
import { decisionClassifierSelection, decisionClassifierValue, type DecisionConfig } from "../config/settings.ts";
import { TIERS, type Tier } from "../decision/tiers.ts";
import { CHAT_VALUE, type Conflict, type ConflictAnswer, type ConflictOption } from "../moa/conflicts.ts";
import type { CancelSession } from "../runtime/cancelRun.ts";
import type { ModelRef, ThinkingLevel } from "../shared/modelRefs.ts";
import { UI_TICK_MS } from "./chrome.ts";
import {
	dialogKeybindings,
	EDITOR_KEYS,
	followKeybindings,
	SELECT_KEYS,
	VIEWER_KEYS,
	withKeyLabels,
	type DialogKeybindings,
	type DialogKeys,
} from "./dialogKeys.ts";
import { ConflictReview, type ConflictResult } from "./generated/moa/conflict.ts";
import { type Level, type Model, refLabel } from "./generated/moa/data.ts";
import { ModelThinkingPicker, type PickResult } from "./generated/moa/model-picker.ts";
import { CancelOverlay, ExtensionSelect, WorkingOverlay } from "./generated/moa/overlays.ts";
import { ModelSlots, type SlotPick } from "./generated/moa/pickers.ts";
import { MoaPreflight, type MoaPick } from "./generated/moa/preflight.ts";
import { MoaTable } from "./generated/moa/progress.ts";
import { PromptEditor } from "./generated/moa/prompt-editor.ts";
import { FindingsViewer, ObserveOverlay, PlanReview, type ReviewDecision, type ReviewLabels } from "./generated/moa/review.ts";
import { type DraftRoster, RosterManager } from "./generated/moa/roster.ts";
import { type ClassifierChoices, MoaSettings, type SettingsDraft } from "./generated/moa/settings.ts";
import { MIN_ROOM, type Room } from "./generated/topping/layout.ts";
import type { ObserveSession } from "./observeOverlay.ts";
import { BLOCKED_ON_USER } from "./programStatus.ts";

/** A dialog result: `undefined` means it failed, was cancelled, or did not apply. */
export function reportDialogFailure(ctx: ExtensionContext, what: string, error: unknown): void {
	ctx.ui.notify(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
}

/** The generated dialogs' `Model` list from pi's model registry. */
export function toDialogModels(ctx: ExtensionContext, available: readonly ModelRef[]): Model[] {
	const catalogue = getModelCatalogue(ctx.modelRegistry as Parameters<typeof getModelCatalogue>[0]);
	const current = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
	return available.map((ref): Model => {
		const levels = catalogue.thinkingLevelsFor(ref);
		return {
			ref,
			...(levels.length > 0 ? { levels } : {}),
			...(current !== undefined && current.provider === ref.provider && current.id === ref.id ? { current: true } : {}),
		};
	});
}

// ── Sizes ────────────────────────────────────────────────────────────────────

/** Each dialog's full width in columns. On a narrower terminal pi narrows the overlay and the dialog fits itself, down to 80. */
export const DIALOG_WIDTH = {
	settings: 96,
	roster: 96,
	preflight: 96,
	slots: 96,
	picker: 96,
	cancel: 84,
	working: 80,
	select: 84,
	conflict: 96,
	table: 96,
	prompt: 96,
} as const;

/** The full height of the dialogs that take one; each shows fewer lines in a shorter terminal, down to 24 rows. */
export const DIALOG_HEIGHT = {
	table: 24,
	prompt: 36,
} as const;

/** Columns and rows of the terminal a dialog opens in. */
export interface TerminalSize {
	columns: number;
	rows: number;
}

/** The terminal assumed where pi reports no size: the least the dialogs lay themselves out for. */
const DEFAULT_TERMINAL: TerminalSize = { columns: MIN_ROOM.width, rows: MIN_ROOM.height };

const whole = (reported: number | undefined, fallback: number): number =>
	reported !== undefined && Number.isFinite(reported) && reported > 0 ? Math.floor(reported) : fallback;

/** The size pi's terminal reports, 80x24 for a dimension it does not report. */
export function terminalSizeOf(tui: { terminal?: { columns?: number; rows?: number } }): TerminalSize {
	return { columns: whole(tui.terminal?.columns, DEFAULT_TERMINAL.columns), rows: whole(tui.terminal?.rows, DEFAULT_TERMINAL.rows) };
}

/** The share of the terminal's columns and rows a markdown viewer takes when it opens. */
export const VIEWER_SHARE = 0.9;

/** The most a markdown viewer takes, however large the terminal, so its lines of prose stay readable. */
export const VIEWER_MAX: Room = { width: 140, height: 60 };

/**
 * The full size of a markdown viewer (plan review, findings viewer, observer) opened in
 * `terminal`: VIEWER_SHARE of it, at most VIEWER_MAX, and never under 80x24, the least the
 * viewers lay themselves out for. Worked out once, when the viewer opens: a terminal made smaller
 * afterwards still shrinks it, because pi narrows the overlay and the viewer fits itself; a
 * larger one does not grow it until it is opened again.
 */
export function viewerSize(terminal: TerminalSize): Room {
	const share = (cells: number, least: number, most: number) =>
		Math.max(least, Math.min(most, Math.floor(cells * VIEWER_SHARE)));
	return {
		width: share(terminal.columns, MIN_ROOM.width, VIEWER_MAX.width),
		height: share(terminal.rows, MIN_ROOM.height, VIEWER_MAX.height),
	};
}

/** A markdown viewer's overlay width in `terminal`. */
const viewerWidth = (terminal: TerminalSize): number => viewerSize(terminal).width;

/** An overlay's width: fixed, or worked out from the terminal the dialog opens in. */
type DialogWidth = number | ((terminal: TerminalSize) => number);

const widthIn = (width: DialogWidth, terminal: TerminalSize): number =>
	typeof width === "function" ? width(terminal) : width;

/** `maxHeight` for `showOpenTuiDialog`: the dialogs may take every row; they fit themselves inside. */
export const DIALOG_MAX_HEIGHT = 1;

/** What pi reports the session blocked on while a decision dialog is open: the record the program-status bridge writes too. */
const WAITING = BLOCKED_ON_USER.message;

/** The picker's level for a model no level was picked for: the host's saved or current level. */
export type DefaultLevelFor = (ref: ModelRef, levels: ThinkingLevel[]) => ThinkingLevel | undefined;

/** What an empty slot's picker highlights first; never an assignment. */
export type SlotHighlight = { ref?: ModelRef; thinking?: ThinkingLevel } | undefined;

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * MoA's dialogs on screen in one pi UI, in the order they opened: the last one is on top.
 *
 * pi sends a pointer event to the overlay under the pointer, whatever has the keyboard. With the
 * observer open over the cancel list (F3 after F4, or the other way round), a click on a cell of
 * the lower one that the upper one leaves uncovered would act on a dialog the keys cannot reach.
 * So every dialog this module shows takes a place here while it is on screen, and only the top
 * one hands the mouse to its mount. This is not a focus test: the top dialog stays active while
 * pi's editor has the keyboard. Kept per pi UI, so two sessions never see each other's dialogs.
 *
 * What it does not know: a dialog another extension shows, or a second loaded copy of this
 * module. And it follows opening and closing only. No host here keeps its overlay's handle, so
 * none is hidden or brought to the front while it is open; a host that starts to must tell this
 * list.
 */
const openDialogs = new WeakMap<object, object[]>();

/** A dialog's place among MoA's dialogs in one pi UI, from when it opens until `leave`. */
interface DialogPlace {
	/** No other dialog of MoA's opened after this one and is still on screen. False after `leave`. */
	isTop(): boolean;
	/** The dialog closed. Safe to call again, and in any order among the open dialogs. */
	leave(): void;
}

function enterDialogStack(ui: object): DialogPlace {
	const place = {};
	const stack = openDialogs.get(ui) ?? [];
	openDialogs.set(ui, stack);
	stack.push(place);
	return {
		isTop: () => stack.at(-1) === place,
		leave: () => {
			const index = stack.indexOf(place);
			if (index >= 0) stack.splice(index, 1);
		},
	};
}

/**
 * `component` taking the mouse only while it is MoA's top dialog in `ui`, and leaving the stack
 * when pi disposes it. Under another of MoA's dialogs it answers without asking its mount: a
 * press and a wheel notch end there, so neither the dialog nor what lies behind it reacts, and
 * the rest of a gesture is left to pi. Mutated, so pi's reference stays the component. Returns
 * its place.
 */
function topDialogOnly<C extends object>(component: C, ui: object): DialogPlace {
	const target = component as { handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined; dispose?: () => void };
	const place = enterDialogStack(ui);
	if (typeof target.handleMouse === "function") {
		const handle = target.handleMouse.bind(target);
		target.handleMouse = (event) => {
			if (place.isTop()) return handle(event);
			return event.type === "press" || event.type === "wheel" ? { handled: true } : undefined;
		};
	}
	const dispose = target.dispose?.bind(target);
	target.dispose = () => {
		place.leave();
		dispose?.();
	};
	return place;
}

/** `options` with its width replaced by `width()`, resolved when pi shows the overlay. */
function withOverlayWidth(options: OverlayOptions | (() => OverlayOptions), width: () => number): () => OverlayOptions {
	return () => ({ ...(typeof options === "function" ? options() : options), width: width() });
}

/**
 * `showOpenTuiDialog`, the dialog following pi's keybindings for `keys`. pi hands an overlay
 * its keybindings when it mounts it, and `build` runs inside that mount, so both the input
 * translation and the key rows' labels come from the user's bindings. `build` also gets the
 * terminal's size there, and a `width` worked out from it sizes the overlay: pi resolves the
 * overlay's options only after the mount, so the overlay is as wide as the dialog built in it.
 */
function showDialog<T>(
	ctx: ExtensionContext,
	keys: DialogKeys,
	build: (done: (result: T) => void, terminal: TerminalSize) => ReactNode,
	options: Omit<OpenTuiDialogOptions<T>, "width"> & { width: DialogWidth },
	/** Extra `ui.custom` options pi ignores, such as a `SelectPromptTag`. */
	tag?: object,
): Promise<T> {
	let keybindings: DialogKeybindings | undefined;
	let terminal = DEFAULT_TERMINAL;
	// Set by the factory and called once the dialog is over; see `showOpenTuiOverlay`.
	let release: (() => void) | undefined;
	const { width } = options;
	const custom: ExtensionContext["ui"]["custom"] = (factory, customOptions) => {
		const sized = typeof width === "function" && customOptions?.overlayOptions
			? { ...customOptions, overlayOptions: withOverlayWidth(customOptions.overlayOptions, () => width(terminal)) }
			: customOptions;
		return ctx.ui.custom(
			(tui, theme, piKeybindings, done) => {
				keybindings = dialogKeybindings(piKeybindings);
				terminal = terminalSizeOf(tui);
				// A dialog that finished before it was shown never takes a place: pi drops its component.
				let over = false;
				let place: DialogPlace | undefined;
				const component = factory(tui, theme, piKeybindings, (result) => {
					over = true;
					place?.leave();
					done(result);
				});
				const shown = <C extends object>(ready: C): C => {
					if (!over) place = topDialogOnly(ready, tui);
					release = () => (ready as { dispose?: () => void }).dispose?.();
					return followKeybindings(ready, keybindings, keys);
				};
				return component instanceof Promise ? component.then(shown) : shown(component);
			},
			tag ? ({ ...sized, ...tag } as typeof customOptions) : sized,
		);
	};
	// The mount starts at the width for the assumed terminal; pi's first render resizes it to the overlay's.
	return showOpenTuiDialog<T>(
		{ mode: ctx.mode, ui: { custom } },
		(done) => withKeyLabels(build(done, terminal), keybindings, keys),
		{ ...options, width: widthIn(width, terminal) },
	).finally(() => release?.());
}

/**
 * Show a generated dialog as an overlay that does not report the user as blocked. The cancel
 * list and the observer open during a run the user is watching, not a decision pi should
 * report as pending. Otherwise `showOpenTuiDialog`'s mount: the overlay may take every row,
 * `useTerminalDimensions` inside it reports the overlay's width and the terminal's rows, and
 * the dialog follows pi's keybindings for `keys`. As in `showDialog`, `build` gets the terminal's
 * size and a `width` worked out from it sizes the overlay.
 */
async function showOpenTuiOverlay<T>(
	ctx: ExtensionContext,
	keys: DialogKeys,
	build: (done: (result: T) => void, terminal: TerminalSize) => ReactNode,
	options: {
		width: DialogWidth;
		fallback: T;
		/**
		 * Takes the dialog's input instead of the dialog, after pi's keybindings are applied, for a
		 * dialog that draws its keys but leaves handling them to the host. `close` ends the dialog.
		 */
		onInput?: (data: string, close: (value: T) => void) => void;
	},
): Promise<T> {
	if (ctx.mode !== "tui") return options.fallback;
	let terminal = DEFAULT_TERMINAL;
	const overlayOptions = (): OverlayOptions => ({ width: widthIn(options.width, terminal), maxHeight: "100%" });
	// Set by the factory: disposes the component, which takes the dialog off MoA's stack and
	// unmounts it. Called once `ui.custom` is over, however it ended, because pi does not dispose a
	// component it never showed: a show that failed, or a dialog that closed between the factory
	// and the show. Such a dialog would otherwise stay on top of the stack with its timers running.
	let release: (() => void) | undefined;
	const outcome = await ctx.ui.custom<Outcome<T>>(
		(tui, piTheme, piKeybindings, done) => {
			const keybindings = dialogKeybindings(piKeybindings);
			terminal = terminalSizeOf(tui);
			let settled = false;
			let place: DialogPlace | undefined;
			const settle = (result: Outcome<T>) => {
				if (settled) return;
				settled = true;
				place?.leave();
				done(result);
			};
			const rows = () => terminalSizeOf(tui).rows;
			const mounted = mountOpenTui(withKeyLabels(build((value) => settle({ ok: true, value }), terminal), keybindings, keys), {
				width: widthIn(options.width, terminal),
				height: rows(),
				theme: resolveTheme(piTheme),
				fitContent: true,
				onCommit: () => tui.requestRender(),
				onExit: () => settle({ ok: true, value: options.fallback }),
				onError: (error, info) => {
					if (info.kind === "uncaught") settle({ ok: false, error });
				},
			});
			// The first render is synchronous: a dialog that finished before it was shown is
			// taken down here, because pi drops such a component without disposing it.
			if (settled) mounted.unmount();
			const component = followKeybindings({
				render: (width: number) => {
					mounted.resize(width, rows());
					return mounted.lines();
				},
				handleInput: (data: string) => {
					try {
						if (options.onInput) options.onInput(data, (value) => settle({ ok: true, value }));
						else mounted.input(data);
					} catch (error) {
						settle({ ok: false, error });
					}
				},
				// The component and the mount share their origin and their bounds, so the event goes on as
				// it came, and so does the answer: dropping it would leave a press and the wheel unhandled.
				handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
					try {
						return mounted.handleMouse(event);
					} catch (error) {
						settle({ ok: false, error });
						return undefined;
					}
				},
				invalidate: () => mounted.setTheme(resolveTheme(piTheme)),
				dispose: () => mounted.unmount(),
			}, keybindings, keys);
			// A dialog that finished before it was shown never takes a place: pi drops its component.
			if (!settled) place = topDialogOnly(component, tui);
			release = () => component.dispose();
			return component;
		},
		// A width worked out from the terminal waits for the mount, which pi runs before it resolves these.
		{ overlay: true, overlayOptions: typeof options.width === "function" ? overlayOptions : overlayOptions() },
	).finally(() => release?.());
	if (!outcome.ok) throw outcome.error;
	return outcome.value;
}

// ── Prompt editor ────────────────────────────────────────────────────────────

/** Generated prompt editor, matching `showPromptEditor`'s contract. `paths` is what `@name` searches. */
export async function openPromptEditorDialog(
	ctx: ExtensionContext,
	title: string,
	prefill?: string,
	paths: readonly string[] = [],
): Promise<string | undefined> {
	try {
		return await showDialog<string | undefined>(
			ctx,
			EDITOR_KEYS,
			(done) => createElement(PromptEditor, {
				width: DIALOG_WIDTH.prompt,
				height: DIALOG_HEIGHT.prompt,
				title,
				prefill: prefill ?? "",
				paths: [...paths],
				onSubmit: (text: string) => done(text),
				onCancel: () => done(undefined),
			}),
			{ title: WAITING, width: DIALOG_WIDTH.prompt, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Prompt editor", error);
		return undefined;
	}
}

// ── Model picker ─────────────────────────────────────────────────────────────

/** One model + thinking pick, as the call sites consume it. */
export function pickResultOf(result: PickResult): { ref: ModelRef; thinking: ThinkingLevel } | undefined {
	if (result === "back" || result === undefined) return undefined;
	return { ref: result.ref, thinking: result.thinking };
}

/** Generated model + thinking picker (splash's, shared with persona-audit), matching `showModelThinkingPicker`'s contract. */
export async function openModelThinkingPickerDialog(
	ctx: ExtensionContext,
	models: Model[],
	title: string,
	defaultRef?: ModelRef,
	defaultThinking?: ThinkingLevel,
	defaultLevelFor?: DefaultLevelFor,
): Promise<{ ref: ModelRef; thinking: ThinkingLevel } | undefined> {
	try {
		const result = await showDialog<PickResult>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(ModelThinkingPicker, {
				width: DIALOG_WIDTH.picker,
				title,
				models,
				...(defaultRef ? { defaultRef } : {}),
				...(defaultThinking ? { defaultThinking } : {}),
				...(defaultLevelFor ? { defaultLevelFor } : {}),
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.picker, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return pickResultOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Model picker", error);
		return undefined;
	}
}

// ── Opinion / debate slots ───────────────────────────────────────────────────

export interface SlotsOut {
	models: ModelRef[];
	thinking: (ThinkingLevel | undefined)[];
	thinkingSelections: Record<string, ThinkingLevel>;
	rounds?: number;
}

/** The slot overview's result as the call sites consume it: dense, slot-ordered, each model paired with its own level. */
export function slotsOutOf(result: SlotPick | undefined): SlotsOut | undefined {
	if (!result) return undefined;
	const models: ModelRef[] = [];
	const thinking: (ThinkingLevel | undefined)[] = [];
	const thinkingSelections: Record<string, ThinkingLevel> = {};
	for (const slot of result.slots) {
		if (slot.ref) {
			models.push(slot.ref);
			thinking.push(slot.thinking);
			if (slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
		}
	}
	return { models, thinking, thinkingSelections, ...(result.rounds !== undefined ? { rounds: result.rounds } : {}) };
}

export interface SlotsDialogOptions {
	/** What each empty slot's picker highlights first. */
	highlights?: readonly SlotHighlight[];
	defaultLevelFor?: DefaultLevelFor;
}

/** Generated slots picker, matching `showOpinionModelPicker`'s contract. Every slot starts empty. */
export async function openOpinionSlotsDialog(ctx: ExtensionContext, models: Model[], options: SlotsDialogOptions = {}): Promise<SlotsOut | undefined> {
	try {
		const result = await showDialog<SlotPick | undefined>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(ModelSlots, {
				width: DIALOG_WIDTH.slots,
				models,
				title: "MF Opinion — choose opinion models",
				kind: "Opinion",
				min: 1,
				max: 5,
				...(options.highlights ? { highlights: [...options.highlights] } : {}),
				...(options.defaultLevelFor ? { defaultLevelFor: options.defaultLevelFor } : {}),
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.slots, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return slotsOutOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Opinion model picker", error);
		return undefined;
	}
}

/** Generated slots picker, matching `showDebateModelPicker`'s contract. Every slot starts empty. */
export async function openDebateSlotsDialog(
	ctx: ExtensionContext,
	models: Model[],
	rounds: { value: number; min: number; max: number },
	options: SlotsDialogOptions = {},
): Promise<SlotsOut | undefined> {
	try {
		const result = await showDialog<SlotPick | undefined>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(ModelSlots, {
				width: DIALOG_WIDTH.slots,
				models,
				title: "MF Debate — choose debating models",
				kind: "Debater",
				min: 2,
				max: 5,
				rounds,
				...(options.highlights ? { highlights: [...options.highlights] } : {}),
				...(options.defaultLevelFor ? { defaultLevelFor: options.defaultLevelFor } : {}),
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.slots, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return slotsOutOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Debate model picker", error);
		return undefined;
	}
}

// ── Conflict review ──────────────────────────────────────────────────────────

function toDialogConflictOption(option: ConflictOption): { value: string; label: string; description: string; recommended?: boolean } {
	return {
		value: option.value === CHAT_VALUE ? "chat" : option.value,
		label: option.label,
		description: option.description ?? "",
		...(option.recommended ? { recommended: true } : {}),
	};
}

export function toDialogConflicts(conflicts: readonly Conflict[]): { id: string; label: string; prompt: string; options: { value: string; label: string; description: string; recommended?: boolean }[] }[] {
	return conflicts.map((conflict) => ({
		id: conflict.id,
		label: conflict.label,
		prompt: conflict.prompt,
		options: conflict.options.map(toDialogConflictOption),
	}));
}

export function conflictAnswerOf(answer: ConflictResult["answers"][number]): ConflictAnswer {
	return {
		optionValue: answer.optionValue === "chat" ? CHAT_VALUE : answer.optionValue,
		kind: answer.kind,
		...(answer.chatText !== undefined ? { chatText: answer.chatText } : {}),
	};
}

/**
 * Generated conflict review. Resolves with the user's answers (the auto-reconciled ones the
 * dialog lists are left to the caller, which already holds them), or undefined on a failure.
 */
export async function openConflictReviewDialog(
	ctx: ExtensionContext,
	conflicts: readonly Conflict[],
	autoReconciled?: readonly Conflict[],
): Promise<{ cancelled: boolean; answers: Map<string, ConflictAnswer> } | undefined> {
	try {
		const result = await showDialog<ConflictResult>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(ConflictReview, {
				width: DIALOG_WIDTH.conflict,
				conflicts: toDialogConflicts(conflicts),
				autoReconciled: autoReconciled ? toDialogConflicts(autoReconciled) : [],
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.conflict, maxHeight: DIALOG_MAX_HEIGHT, fallback: { cancelled: true, answers: [] } },
		);
		return {
			cancelled: result.cancelled,
			answers: new Map(result.answers.filter((answer) => answer.kind !== "auto").map((answer) => [answer.conflictId, conflictAnswerOf(answer)])),
		};
	} catch (error) {
		reportDialogFailure(ctx, "Conflict review", error);
		return undefined;
	}
}

// ── Verification findings ────────────────────────────────────────────────────

/** Generated findings viewer, matching `showVerificationFindings`'s contract. */
export async function openFindingsViewerDialog(ctx: ExtensionContext, markdown: string): Promise<void> {
	try {
		await showDialog<void>(
			ctx,
			VIEWER_KEYS,
			(done, terminal) => createElement(FindingsViewer, {
				...viewerSize(terminal),
				markdown,
				onClose: () => done(undefined),
			}),
			{ title: WAITING, width: viewerWidth, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Verification findings", error);
	}
}

// ── Plan review ──────────────────────────────────────────────────────────────

export interface PlanReviewInfo {
	proposers: ModelRef[];
	synthesizer: ModelRef;
	proposerPlans?: { proposerIndex: number; model: ModelRef; markdown: string }[];
	verdictsMarkdown?: string;
}

/** A plan-review decision in the call sites' shape (`"chat"`, not `{ chat }`). */
export type DialogReviewDecision = "approve" | "keep" | "edit" | "chat";

/** Wording for a review of something other than a MoA plan: a saved plan, a planning brief. */
export type PlanReviewDialogLabels = ReviewLabels;

/**
 * The plan review's props but its size, which comes from the terminal it opens in (`viewerSize`):
 * a MoA plan with its proposals and verdicts, or any other text with its own wording.
 */
export function planReviewDialogProps(
	planMarkdown: string,
	info: PlanReviewInfo | undefined,
	planName?: string,
	allowChat = false,
	labels?: PlanReviewDialogLabels,
) {
	return {
		...(planName !== undefined ? { planName } : {}),
		...(info ? { synthesizer: info.synthesizer } : {}),
		proposers: info?.proposers ?? [],
		allowChat,
		synthesized: planMarkdown,
		...(info?.proposerPlans && info.proposerPlans.length > 0
			? { proposerPlans: info.proposerPlans.map((p) => ({ index: p.proposerIndex, model: p.model, markdown: p.markdown })) }
			: {}),
		...(info?.verdictsMarkdown !== undefined ? { verdicts: info.verdictsMarkdown } : {}),
		...(labels ? { labels } : {}),
	};
}

export function reviewDecisionOf(decision: ReviewDecision): DialogReviewDecision {
	return decision === "approve" || decision === "keep" || decision === "edit" ? decision : "chat";
}

/** Generated plan review, matching `showPlanReview`'s contract. */
export async function openPlanReviewDialog(
	ctx: ExtensionContext,
	planMarkdown: string,
	info: PlanReviewInfo | undefined,
	planName?: string,
	allowChat = false,
	labels?: PlanReviewDialogLabels,
): Promise<DialogReviewDecision | undefined> {
	try {
		const result = await showDialog<ReviewDecision | undefined>(
			ctx,
			VIEWER_KEYS,
			(done, terminal) => createElement(PlanReview, {
				...viewerSize(terminal),
				...planReviewDialogProps(planMarkdown, info, planName, allowChat, labels),
				onDone: (decision: ReviewDecision) => done(decision),
			}),
			{ title: WAITING, width: viewerWidth, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return result === undefined ? undefined : reviewDecisionOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "Plan review", error);
		return undefined;
	}
}

// ── Cancel overlay ───────────────────────────────────────────────────────────

const CANCEL_STATE_MAP: Record<string, string> = {
	running: "working",
	cancelling: "working",
	done: "done",
	error: "error",
	cancelled: "cancelled",
};

export interface CancelDialogAgent {
	label: string;
	state: string;
	activity?: string;
	loopCount: number;
	ctx?: number;
	ctxWindow?: number;
}

/** The cancel list's rows from the session's live run: label, state, tool activity, loop count and context. */
export function cancelDialogAgents(session: CancelSession): CancelDialogAgent[] {
	const run = session.run;
	if (!run) return [];
	return run.agents.map((agent, index) => {
		const extras = session.getExtras?.(index);
		return {
			label: agent.label,
			state: CANCEL_STATE_MAP[agent.state] ?? "working",
			...(extras?.activity !== undefined ? { activity: extras.activity } : {}),
			loopCount: extras?.loopCount ?? 0,
			...(extras?.contextTokens !== undefined || extras?.contextWindow !== undefined
				? { ctx: extras.contextTokens ?? 0, ctxWindow: extras.contextWindow ?? 0 }
				: {}),
		};
	});
}

/** Re-renders every tick so a tick, timer or callback never shows stale state; `done` closes the dialog. */
function useLiveSession(session: { closeOverlay?: () => void }, done: () => void): number {
	const [tick, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), UI_TICK_MS);
		const close = () => done();
		// Orchestrators force-close the overlay before competing UIs through the session bridge.
		session.closeOverlay = close;
		return () => {
			clearInterval(timer);
			if (session.closeOverlay === close) session.closeOverlay = undefined;
		};
	}, [session, done]);
	return tick;
}

/**
 * The cancel list drawn from `session.run` on every tick, so it never shows stale rows and
 * survives the orchestrator swapping `session.run` between phases while it is open. Enter
 * cancels the highlighted agent and keeps the list open; Cancel ALL aborts the run and closes.
 */
function LiveCancelOverlay({ session, done }: { session: CancelSession; done: () => void }) {
	useLiveSession(session, done);
	const run = session.run;
	return createElement(CancelOverlay, {
		width: DIALOG_WIDTH.cancel,
		title: session.title,
		agents: cancelDialogAgents(session),
		onCancel: (index: number) => run?.cancel(index),
		onCancelAll: () => {
			run?.cancelAll();
			done();
		},
		onClose: done,
	});
}

/** Generated cancel overlay, matching `showCancelOverlay`'s contract. Does not report the user as blocked. */
export async function openCancelOverlayDialog(ctx: ExtensionContext, session: CancelSession): Promise<void> {
	try {
		await showOpenTuiOverlay<void>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(LiveCancelOverlay, { session, done: () => done(undefined) }),
			{ width: DIALOG_WIDTH.cancel, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Cancel overlay", error);
	}
}

// ── Observe overlay ──────────────────────────────────────────────────────────

/** One agent in the observer: its transcript already rendered as markdown in `body`. */
export interface ObserveDialogAgent {
	label: string;
	model: string;
	task: string;
	state: string;
	lines: string[];
	body?: string;
}

/** The observer drawn from the session on every tick, so the transcript streams while it is open. */
function LiveObserveOverlay({ session, agentsOf, size, done }: {
	session: ObserveSession;
	agentsOf: (session: ObserveSession) => ObserveDialogAgent[];
	/** The observer's full size, from the terminal it opened in. */
	size: Room;
	done: () => void;
}) {
	const tick = useLiveSession(session, done);
	return createElement(ObserveOverlay, {
		...size,
		title: session.title,
		phase: session.phase === "synthesizing" ? "synthesizing" : "fan-out",
		agents: agentsOf(session),
		spin: tick,
		onClose: done,
	});
}

/** Generated observe overlay, matching `showObserveOverlay`'s contract. Does not report the user as blocked. */
export async function openObserveOverlayDialog(
	ctx: ExtensionContext,
	session: ObserveSession,
	agentsOf: (session: ObserveSession) => ObserveDialogAgent[],
): Promise<void> {
	try {
		await showOpenTuiOverlay<void>(
			ctx,
			VIEWER_KEYS,
			(done, terminal) => createElement(LiveObserveOverlay, { session, agentsOf, size: viewerSize(terminal), done: () => done(undefined) }),
			{ width: viewerWidth, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "Observe overlay", error);
	}
}

// ── Working card ─────────────────────────────────────────────────────────────

/** What the working card shows: the title, the work under way, and what skipping it does. */
export interface WorkingDialogProps {
	title: string;
	detail: string;
	/** What skipping means, e.g. "Skipping uses a name made from your prompt." */
	note: string;
	/** The skip button, e.g. "Skip naming". */
	skipLabel: string;
}

/** Bridge an outside owner uses to close a card it does not render. Mirrors `CancelSession.closeOverlay`. */
export interface WorkingDialogSession {
	closeOverlay?: () => void;
	/** Set when close was requested before the card mounted. */
	closeRequested?: boolean;
}

/** The card redrawn every tick, so the spinner turns, the detail shimmers and the clock runs. */
function LiveWorkingOverlay({ props, session, startedAt, done, skip }: {
	props: WorkingDialogProps;
	session: WorkingDialogSession;
	startedAt: number;
	done: () => void;
	/** A press on the card's button: what the confirm and cancel keys do. */
	skip: () => void;
}) {
	const tick = useLiveSession(session, done);
	// The work can settle before pi mounts the card; close it as soon as it is up.
	useEffect(() => {
		if (session.closeRequested) done();
	}, [session, done]);
	return createElement(WorkingOverlay, { width: DIALOG_WIDTH.working, ...props, elapsedMs: Date.now() - startedAt, spin: tick, onSkip: skip });
}

/**
 * Generated working card, matching `showWorkingOverlay`'s contract. Does not report the user as
 * blocked: the work continues without them. A press on its button, and the user's confirm and
 * cancel keys (Enter and Esc by default, as the card's key row says), call `onSkip` and close it;
 * every other key is swallowed, so stray typing does not queue into whatever mounts next.
 */
export async function openWorkingOverlayDialog(
	ctx: ExtensionContext,
	props: WorkingDialogProps,
	session: WorkingDialogSession,
	onSkip: () => void,
): Promise<void> {
	const startedAt = Date.now();
	try {
		await showOpenTuiOverlay<void>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(LiveWorkingOverlay, {
				props,
				session,
				startedAt,
				done: () => done(undefined),
				skip: () => {
					onSkip();
					done(undefined);
				},
			}),
			{
				width: DIALOG_WIDTH.working,
				fallback: undefined,
				onInput: (data, close) => {
					// Under the kitty protocol the release of the key that closed the previous dialog
					// (Enter submitting the prompt editor) can reach this card a tick later. Only a press skips.
					if (isKeyRelease(data)) return;
					if (!matchesKey(data, Key.escape) && !matchesKey(data, Key.enter)) return;
					onSkip();
					close(undefined);
				},
			},
		);
	} catch (error) {
		reportDialogFailure(ctx, "Working overlay", error);
	}
}

// ── Select prompt (ctx.ui.select stand-in) ──────────────────────────────────

/** What a select prompt's footer says Esc and Cancel do: the highlighted option, then `escNote`. */
export interface SelectPromptCopy {
	/** The sentence after the highlighted option, e.g. "Esc cancels /mf-spec; nothing is saved." */
	escNote: string;
	/** The Cancel button's hint, e.g. "Cancel /mf-spec; nothing is saved." */
	cancelHint: string;
}

/**
 * The `ui.custom` option naming what a select prompt asks. pi ignores it; a host or test that
 * answers the prompt without drawing it reads the exact title and options from it.
 */
export interface SelectPromptTag {
	selectPrompt: { title: string; options: string[] };
}

/** The columns a select prompt's body has for its text: the dialog's width less its rail and padding. */
export function selectPromptBodyWidth(terminalColumns: number = process.stdout.columns ?? 80): number {
	return Math.min(DIALOG_WIDTH.select, terminalColumns) - 4;
}

/**
 * Generated `ctx.ui.select` mirror: the prompt (first line the heading, the rest its body),
 * one row per option, Select / Cancel. Resolves the chosen option, or undefined on Esc or
 * Cancel. If the dialog cannot be drawn, the failure is reported and pi's own select asks instead.
 */
export async function openExtensionSelectDialog(
	ctx: ExtensionContext,
	title: string,
	options: string[],
	copy: SelectPromptCopy,
): Promise<string | undefined> {
	const tag: SelectPromptTag = { selectPrompt: { title, options: [...options] } };
	try {
		return await showDialog<string | undefined>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(ExtensionSelect, {
				width: DIALOG_WIDTH.select,
				title,
				options,
				escNote: copy.escNote,
				cancelHint: copy.cancelHint,
				onDone: (choice: string | undefined) => done(choice),
			}),
			{ title: WAITING, width: DIALOG_WIDTH.select, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
			tag,
		);
	} catch (error) {
		reportDialogFailure(ctx, "Prompt", error);
		return ctx.ui.select(title, options);
	}
}

// ── Settings + rosters ───────────────────────────────────────────────────────

export function toDialogRosters(rosters: readonly PlanRoster[]): DraftRoster[] {
	return rosters.map((roster) => ({
		name: roster.name,
		proposers: roster.proposers.map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
		synthesizer: roster.synthesizer ? { ref: roster.synthesizer.ref, thinking: roster.synthesizer.thinking } : undefined,
		implementer: roster.implementer ? { ref: roster.implementer.ref, thinking: roster.implementer.thinking } : undefined,
		verifier: roster.verifier ? { ref: roster.verifier.ref, thinking: roster.verifier.thinking } : undefined,
	}));
}

/** The saved rosters from the manager's drafts: complete ones only, proposers dense and slot-ordered. */
export function fromDialogRosters(rosters: readonly DraftRoster[]): PlanRoster[] {
	return rosters.flatMap((roster) => {
		const synthesizer = roster.synthesizer ? { ref: roster.synthesizer.ref, thinking: roster.synthesizer.thinking } : undefined;
		const implementer = roster.implementer ? { ref: roster.implementer.ref, thinking: roster.implementer.thinking } : undefined;
		const verifier = roster.verifier ? { ref: roster.verifier.ref, thinking: roster.verifier.thinking } : undefined;
		return synthesizer && implementer && verifier
			? [{
				name: roster.name,
				proposers: roster.proposers.filter((slot): slot is { ref: ModelRef; thinking: ThinkingLevel } => slot !== undefined).map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
				synthesizer,
				implementer,
				verifier,
			}]
			: [];
	});
}

/** A planning subagent's row: its label, the picker title and the guidance under it. */
export interface SettingsAgentMeta {
	menuLabel: string;
	title: string;
	description: string;
}

export interface SettingsDialogState {
	/** One per planning subagent, then the cheap/fast agent. */
	selections: (ModelRef | undefined)[];
	slotThinking: (ThinkingLevel | undefined)[];
	autoResolveConflicts: boolean;
	useSummaryName: boolean;
	maxConcurrentAgents: number;
	maxVerificationRepairs: number;
	minimalFanoutHeader: boolean;
	rosters: PlanRoster[];
	decision: DecisionConfig;
}

/** The dialog's draft from the extension's state. The classifier pin is `provider/model`, or `""` for auto. */
export function settingsDraftOf(state: SettingsDialogState, agents: readonly SettingsAgentMeta[]): SettingsDraft {
	const classifier = decisionClassifierValue(state.decision);
	return {
		agents: agents.map((meta, index) => ({
			...meta,
			...(state.selections[index] ? { model: state.selections[index] } : {}),
			...(state.slotThinking[index] ? { thinking: state.slotThinking[index] } : {}),
		})),
		cheap: state.selections[agents.length] ?? undefined,
		autoResolveConflicts: state.autoResolveConflicts,
		useSummaryName: state.useSummaryName,
		maxConcurrentAgents: state.maxConcurrentAgents,
		maxVerificationRepairs: state.maxVerificationRepairs,
		minimalFanoutHeader: state.minimalFanoutHeader,
		rosters: state.rosters.map((roster) => ({ name: roster.name })),
		decision: {
			enabled: state.decision.enabled,
			model: classifier === AUTO_CLASSIFIER ? "" : classifier,
			tierRosters: { ...state.decision.tierRosters },
		},
	};
}

/** The tier rows as the dialog edited them, keeping only the tiers the extension knows and the rosters that still exist. */
function tierRostersOf(raw: Partial<Record<string, string>>, rosters: readonly PlanRoster[]): Partial<Record<Tier, string>> {
	const names = new Set(rosters.map((roster) => roster.name.toLowerCase()));
	const out: Partial<Record<Tier, string>> = {};
	for (const tier of TIERS) {
		const name = raw[tier];
		if (name && names.has(name.toLowerCase())) out[tier] = name;
	}
	return out;
}

/** The extension's state from a saved draft; what the dialog does not edit comes from `previous`. */
export function stateOfSettingsDraft(draft: SettingsDraft, agents: number, previous: SettingsDialogState): SettingsDialogState {
	const classifier = decisionClassifierSelection(draft.decision.model || AUTO_CLASSIFIER);
	return {
		selections: [
			...Array.from({ length: agents }, (_, index) => draft.agents[index]?.model),
			draft.cheap,
		],
		slotThinking: [
			...Array.from({ length: agents }, (_, index) => draft.agents[index]?.thinking),
			undefined,
		],
		autoResolveConflicts: draft.autoResolveConflicts,
		useSummaryName: draft.useSummaryName,
		maxConcurrentAgents: draft.maxConcurrentAgents,
		maxVerificationRepairs: draft.maxVerificationRepairs,
		minimalFanoutHeader: draft.minimalFanoutHeader,
		rosters: previous.rosters,
		decision: {
			...previous.decision,
			enabled: draft.decision.enabled,
			provider: classifier.provider,
			model: classifier.model,
			tierRosters: tierRostersOf(draft.decision.tierRosters, previous.rosters),
		},
	};
}

/**
 * Generated roster manager, matching `showRosterManager`'s contract. `onChange` sees the saved
 * list after every completed save and confirmed delete, so a caller can persist them at once.
 */
export async function openRosterManagerDialog(
	ctx: ExtensionContext,
	models: Model[],
	rosters: readonly PlanRoster[],
	onChange?: (rosters: PlanRoster[]) => void,
	defaultLevelFor?: DefaultLevelFor,
): Promise<PlanRoster[] | undefined> {
	try {
		const result = await showDialog<DraftRoster[]>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(RosterManager, {
				width: DIALOG_WIDTH.roster,
				models,
				rosters: toDialogRosters(rosters),
				...(defaultLevelFor ? { defaultLevelFor } : {}),
				onChange: (drafts: DraftRoster[]) => onChange?.(fromDialogRosters(drafts)),
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.roster, maxHeight: DIALOG_MAX_HEIGHT, fallback: [] },
		);
		return fromDialogRosters(result);
	} catch (error) {
		reportDialogFailure(ctx, "Roster manager", error);
		return undefined;
	}
}

export interface SettingsDialogHooks {
	/** The dialog title; the first run says why the dialog opened in place of the plan prompt. */
	title?: string;
	/** The roster manager saved or deleted a roster: persist the list at once. */
	onRostersChanged?: (rosters: PlanRoster[]) => void;
	defaultLevelFor?: DefaultLevelFor;
}

/**
 * Generated settings dialog with the nested roster manager, matching `showMoaSetup`'s visible
 * surface. The dialog closes around the roster manager and reopens with the draft intact.
 */
export async function openMoaSettingsDialog(
	ctx: ExtensionContext,
	models: Model[],
	state: SettingsDialogState,
	agents: readonly SettingsAgentMeta[],
	classifiers: ClassifierChoices,
	hooks: SettingsDialogHooks = {},
): Promise<SettingsDialogState | undefined> {
	try {
		let current = state;
		for (;;) {
			const result = await showDialog<{ save: SettingsDraft } | { rosters: SettingsDraft } | undefined>(
				ctx,
				SELECT_KEYS,
				(done) => createElement(MoaSettings, {
					width: DIALOG_WIDTH.settings,
					...(hooks.title !== undefined ? { title: hooks.title } : {}),
					models,
					settings: settingsDraftOf(current, agents),
					classifiers,
					...(hooks.defaultLevelFor ? { defaultLevelFor: hooks.defaultLevelFor } : {}),
					onSave: (draft: SettingsDraft) => done({ save: draft }),
					onCancel: () => done(undefined),
					onRosters: (draft: SettingsDraft) => done({ rosters: draft }),
				}),
				{ title: WAITING, width: DIALOG_WIDTH.settings, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
			);
			if (result === undefined) return undefined;
			if ("rosters" in result) {
				// The draft so far travels around the roster manager, so edits made before the trip survive it.
				const edited = stateOfSettingsDraft(result.rosters, agents.length, current);
				const nextRosters = await openRosterManagerDialog(ctx, models, current.rosters, hooks.onRostersChanged, hooks.defaultLevelFor);
				if (nextRosters === undefined) return undefined;
				current = { ...edited, rosters: nextRosters, decision: { ...edited.decision, tierRosters: { ...current.decision.tierRosters, ...edited.decision.tierRosters } } };
				continue;
			}
			return stateOfSettingsDraft(result.save, agents.length, current);
		}
	} catch (error) {
		reportDialogFailure(ctx, "MoA settings", error);
		return undefined;
	}
}

// ── Pre-flight ───────────────────────────────────────────────────────────────

export type MoaPickOut =
	| { mode: "single" }
	| {
		mode: "moa";
		proposers: ModelRef[];
		synthesizer: ModelRef;
		implementer: ModelRef;
		verifier: ModelRef;
		proposerThinking: (ThinkingLevel | undefined)[];
		synthesizerThinking: ThinkingLevel | undefined;
		implementerThinking: ThinkingLevel | undefined;
		verifierThinking: ThinkingLevel | undefined;
		thinkingSelections: Record<string, ThinkingLevel>;
	}
	| undefined;

/** The pre-flight's result as the call sites consume it: dense, slot-ordered proposers, each paired with its own level. */
export function moaPickOf(result: MoaPick | undefined): MoaPickOut {
	if (!result) return undefined;
	if (result.mode === "single") return { mode: "single" };
	const slots = result.slots;
	const proposers: ModelRef[] = [];
	const proposerThinking: (ThinkingLevel | undefined)[] = [];
	const thinkingSelections: Record<string, ThinkingLevel> = {};
	for (let i = 0; i < 5; i++) {
		const slot = slots[i];
		if (slot?.ref) {
			proposers.push(slot.ref);
			proposerThinking.push(slot.thinking);
			if (slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
		}
	}
	const synthesizer = slots[5]?.ref;
	const implementer = slots[6]?.ref;
	const verifier = slots[7]?.ref;
	if (!synthesizer || !implementer || !verifier) return undefined;
	for (const slot of [slots[5], slots[6], slots[7]]) {
		if (slot?.ref && slot.thinking) thinkingSelections[refLabel(slot.ref)] = slot.thinking;
	}
	return {
		mode: "moa",
		proposers,
		synthesizer,
		implementer,
		verifier,
		proposerThinking,
		synthesizerThinking: slots[5]?.thinking,
		implementerThinking: slots[6]?.thinking,
		verifierThinking: slots[7]?.thinking,
		thinkingSelections,
	};
}

/** The rosters the pre-flight can load: the complete ones, in the dialog's shape. */
export function preflightDialogRosters(rosters: readonly PlanRoster[]) {
	return rosters
		.filter((roster) => roster.synthesizer && roster.implementer && roster.verifier)
		.map((roster) => ({
			name: roster.name,
			proposers: roster.proposers.map((slot) => ({ ref: slot.ref, thinking: slot.thinking })),
			synthesizer: { ref: roster.synthesizer.ref, thinking: roster.synthesizer.thinking },
			implementer: { ref: roster.implementer.ref, thinking: roster.implementer.thinking },
			verifier: { ref: roster.verifier.ref, thinking: roster.verifier.thinking },
		}));
}

export interface PreflightDialogOptions {
	/** The note under the title when the decision classifier rated the request. */
	suggestionNote?: string;
	/** The roster the classifier's tier mapped to, applied to every slot up front. */
	suggestedRoster?: string;
	/** The warning for the assigned proposer models, or undefined when the panel is independent enough. */
	diversityWarning?: (refs: ModelRef[]) => string | undefined;
	/** What each empty slot's picker highlights first. */
	highlights?: readonly SlotHighlight[];
	defaultLevelFor?: DefaultLevelFor;
}

/** Generated pre-flight, matching `showMoaModelPicker`'s contract. */
export async function openMoaPreflightDialog(
	ctx: ExtensionContext,
	models: Model[],
	rosters: readonly PlanRoster[],
	options: PreflightDialogOptions = {},
): Promise<MoaPickOut> {
	try {
		const result = await showDialog<MoaPick | undefined>(
			ctx,
			SELECT_KEYS,
			(done) => createElement(MoaPreflight, {
				width: DIALOG_WIDTH.preflight,
				models,
				rosters: preflightDialogRosters(rosters),
				...(options.suggestionNote !== undefined ? { suggestionNote: options.suggestionNote } : {}),
				...(options.suggestedRoster !== undefined ? { suggestedRoster: options.suggestedRoster } : {}),
				...(options.diversityWarning ? { diversityWarning: options.diversityWarning } : {}),
				...(options.highlights ? { highlights: [...options.highlights] } : {}),
				...(options.defaultLevelFor ? { defaultLevelFor: options.defaultLevelFor } : {}),
				onDone: done,
			}),
			{ title: WAITING, width: DIALOG_WIDTH.preflight, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
		return moaPickOf(result);
	} catch (error) {
		reportDialogFailure(ctx, "MoA pre-flight", error);
		return undefined;
	}
}

// ── Table snapshot (view-only; not wired into the transcript) ────────────────

/** Generated fan-out table as a frozen snapshot overlay. */
export async function openMoaTableDialog(
	ctx: ExtensionContext,
	planName: string,
	run: { rows: unknown[]; spin: number; previewVisible: boolean; phaseModels: Record<string, unknown>; activePhase?: string },
): Promise<void> {
	try {
		await showDialog<void>(
			ctx,
			SELECT_KEYS,
			() => createElement(MoaTable, {
				run: run as never,
				width: DIALOG_WIDTH.table,
				planName,
				height: DIALOG_HEIGHT.table,
				frozen: true,
			}),
			{ title: planName, width: DIALOG_WIDTH.table, maxHeight: DIALOG_MAX_HEIGHT, fallback: undefined },
		);
	} catch (error) {
		reportDialogFailure(ctx, "MoA table", error);
	}
}

/** The thinking levels as the generated dialogs type them; the extension's set is the same. */
export type DialogLevel = Level;
