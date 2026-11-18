/**
 * pi's keybindings for the generated dialogs.
 *
 * The generated dialogs react to fixed keys: Esc, Enter, the arrows, Page Up/Down, Home/End,
 * Shift+Enter, Ctrl+G. pi lets the user rebind the actions behind those keys and its own
 * dialogs follow the rebinding, so these do too, in two halves:
 *
 * - Input. A key the user bound to an action reaches the dialog as the key the dialog handles
 *   for it. A default key the user moved off its action does nothing, as in pi's own dialogs.
 *   The viewers' plain Home and End are not pi defaults (Ctrl+Home and Ctrl+End are), so they
 *   keep working beside the user's top and bottom keys. Keys pi has no binding for (Tab, the
 *   dialogs' letters) are untouched.
 * - Key rows. A rebound action's keys reach the dialogs as `KeyLabels`, and the rows name them;
 *   an unbound action is left out. With pi's defaults the rows keep their own wording.
 *
 * Each kind of dialog follows the bindings its pi counterpart does: lists, pickers and forms
 * the `tui.select.*` set (pi's selector, input and model selector), the read-only viewers that
 * set and `tui.altScreen.top`/`bottom` (pi's scroll view), and the prompt editor pi's
 * extension editor's: `tui.select.cancel`, `tui.input.newLine`, `tui.input.submit` and
 * `app.editor.external`. The editor's own editing keys (`tui.editor.*`) are not followed.
 */
import { isKeyRelease, matchesKey, type Keybinding, type KeybindingsManager, type KeyId } from "@earendil-works/pi-tui";
import { createElement, type ReactNode } from "react";
import { KeyLabelsContext, type KeyLabels } from "./generated/moa/keys.ts";

/** One action a dialog follows: the pi binding, and the key the dialog handles for it. */
export interface BoundAction {
	readonly binding: Keybinding;
	/** The input the dialog is handed for any of the user's keys. */
	readonly sends: string;
	/** Where the key rows name the action; left out, the rows do not name it. */
	readonly label?: keyof KeyLabels;
}

export type DialogKeys = readonly BoundAction[];

const ESC = "\u001b";

/** Lists, pickers and forms: pi's selector bindings. */
export const SELECT_KEYS: DialogKeys = [
	{ binding: "tui.select.cancel", sends: ESC, label: "cancel" },
	{ binding: "tui.select.confirm", sends: "\r", label: "confirm" },
	{ binding: "tui.select.up", sends: `${ESC}[A`, label: "up" },
	{ binding: "tui.select.down", sends: `${ESC}[B`, label: "down" },
	{ binding: "tui.select.pageUp", sends: `${ESC}[5~` },
	{ binding: "tui.select.pageDown", sends: `${ESC}[6~` },
];

/** The read-only viewers: the selector bindings, and the scroll view's jumps to either end. */
export const VIEWER_KEYS: DialogKeys = [
	...SELECT_KEYS,
	{ binding: "tui.altScreen.top", sends: `${ESC}[H`, label: "top" },
	{ binding: "tui.altScreen.bottom", sends: `${ESC}[F`, label: "bottom" },
];

/**
 * The prompt editor: pi's extension editor. Newline comes before submit because pi reads `\n`
 * as both Ctrl+J (a newline key) and Enter. Shift+Enter is sent in the kitty encoding.
 */
export const EDITOR_KEYS: DialogKeys = [
	{ binding: "tui.select.cancel", sends: ESC, label: "cancel" },
	{ binding: "tui.input.newLine", sends: `${ESC}[13;2u`, label: "newLine" },
	{ binding: "tui.input.submit", sends: "\r", label: "confirm" },
	{ binding: "app.editor.external", sends: "\u0007", label: "external" },
];

/** What a dialog needs of the keybindings manager pi hands an overlay. */
export type DialogKeybindings = Pick<KeybindingsManager, "matches" | "getKeys" | "getDefinition">;

/** pi's manager, or undefined for a stand-in without it (a test double), which leaves the dialog on its own keys. */
export function dialogKeybindings(value: unknown): DialogKeybindings | undefined {
	const candidate = value as Partial<DialogKeybindings> | null | undefined;
	return typeof candidate?.matches === "function"
		&& typeof candidate.getKeys === "function"
		&& typeof candidate.getDefinition === "function"
		? (candidate as DialogKeybindings)
		: undefined;
}

function defaultKeys(keybindings: DialogKeybindings, binding: Keybinding): KeyId[] {
	const keys = keybindings.getDefinition(binding)?.defaultKeys;
	return keys === undefined ? [] : Array.isArray(keys) ? [...keys] : [keys];
}

/** The input `data` reaches the dialog as, or undefined when it does nothing there. */
export function translateKey(keybindings: DialogKeybindings, keys: DialogKeys, data: string): string | undefined {
	// Releases are not actions; pi only delivers them to components that ask.
	if (isKeyRelease(data)) return data;
	for (const action of keys) if (keybindings.matches(data, action.binding)) return action.sends;
	for (const action of keys) if (defaultKeys(keybindings, action.binding).some((key) => matchesKey(data, key))) return undefined;
	return data;
}

/** Display text for keys, e.g. `["ctrl+home", "home"]` reads `ctrl+home/home`; alt reads option on macOS. */
export function formatKeyText(keys: readonly string[], platform: NodeJS.Platform = process.platform): string {
	return keys
		.map((key) => key.split("+").map((part) => (platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part)).join("+"))
		.join("/");
}

const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((key, index) => key === b[index]);

/** The key rows' labels: an entry only for an action the user rebound, "" for one they unbound. */
export function keyLabels(keybindings: DialogKeybindings, keys: DialogKeys, platform: NodeJS.Platform = process.platform): KeyLabels {
	const labels: KeyLabels = {};
	for (const action of keys) {
		if (!action.label) continue;
		const bound = keybindings.getKeys(action.binding);
		if (!sameKeys(bound, defaultKeys(keybindings, action.binding))) labels[action.label] = formatKeyText(bound, platform);
	}
	return labels;
}

/** `element` with its key rows naming the user's keys; as it is when there is nothing rebound. */
export function withKeyLabels(element: ReactNode, keybindings: DialogKeybindings | undefined, keys: DialogKeys): ReactNode {
	if (!keybindings) return element;
	const labels = keyLabels(keybindings, keys);
	return Object.keys(labels).length === 0 ? element : createElement(KeyLabelsContext.Provider, { value: labels }, element);
}

/** `component`, its input translated first; as it is without keybindings to follow. Mutated, so pi's reference stays the component. */
export function followKeybindings<C extends object>(component: C, keybindings: DialogKeybindings | undefined, keys: DialogKeys): C {
	const target = component as { handleInput?: (data: string) => void };
	if (!keybindings || typeof target.handleInput !== "function") return component;
	const handle = target.handleInput.bind(target);
	target.handleInput = (data: string) => {
		const key = translateKey(keybindings, keys, data);
		if (key !== undefined) handle(key);
	};
	return component;
}
