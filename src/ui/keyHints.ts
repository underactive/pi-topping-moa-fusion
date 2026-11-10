import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Keybinding, KeybindingsManager } from "@earendil-works/pi-tui";

/**
 * Key-hint formatting that reads the host's keybindings from the manager and
 * theme pi hands to a `ctx.ui.custom()` factory.
 *
 * pi's own `keyHint`/`keyText` exports look bindings up through a module-global
 * `getKeybindings()` and a global `theme`. When this extension resolves a
 * different copy of the pi packages than the host runs, those globals are not
 * the host's, so hints would show default keys instead of the user's bindings.
 * pi's own typings advise extensions not to import them for that reason.
 */

/** Display text for configured keys, e.g. `["ctrl+home", "home"]` → `"ctrl+home/home"`. */
export function formatKeyText(keys: readonly string[], platform: NodeJS.Platform = process.platform): string {
	return keys
		.map((key) => key
			.split("+")
			.map((part) => (platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part))
			.join("+"))
		.join("/");
}

/**
 * A styled `"<keys> <description>"` hint, or `undefined` when the user has
 * unbound the action, so callers can omit it rather than print a dangling label.
 */
export function formatKeyHint(
	keybindings: Pick<KeybindingsManager, "getKeys">,
	theme: Pick<Theme, "fg">,
	keybinding: Keybinding,
	description: string,
): string | undefined {
	const keys = keybindings.getKeys(keybinding);
	if (keys.length === 0) return undefined;
	return theme.fg("dim", formatKeyText(keys)) + theme.fg("muted", ` ${description}`);
}
